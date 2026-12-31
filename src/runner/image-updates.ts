import {
  DIGEST_SEPARATOR,
  IMAGE_ID_PREFIX,
  REGISTRY,
  REGISTRY_MESSAGES,
  UPDATE_LABEL,
  UPDATE_POLICY,
  UPDATE_STATUS,
  type UpdateStatus,
} from "../shared/constants.js";
import { describeError } from "../shared/errors.js";
import { isVersionTag, newerTags } from "../shared/image-versions.js";
import type { ImageLabels } from "../shared/protocol.js";
import type { ContainerSummary, DockerClient } from "./docker-client.js";
import { ruleForImage, type ImageProvenance, type ImageTrustPolicy } from "../shared/image-provenance.js";
import {
  imageLabelsOf,
  parseImageReference,
  type ImageReference,
  type RegistryClient,
  type RemoteImage,
} from "./registry-client.js";

/** What reads who published an image, and the policy that says where it matters. */
export interface ProvenanceSource {
  policy: () => ImageTrustPolicy;
  read: (reference: ImageReference, digest: string) => Promise<ImageProvenance>;
}

export interface UpdateCheck {
  status: UpdateStatus;
  checkedAt: number;
  remoteDigest: string | null;
  // Who published the newer image, where a trust rule asks: null where none does, so nothing is read.
  provenance?: ImageProvenance | null;
  // What the newer image says it is; null with no update, and until its labels are read.
  remote: ImageLabels | null;
  // Why it could not be checked; null when it was.
  reason: string | null;
  // The newest tag on the line of the one it runs (1.2.0 → 1.3.0), which only a person can move it to, as the tag
  // is theirs to write. Left out when none is newer, or its tag is no version (latest).
  newerTag?: string;
}

// What one check may still read from Docker Hub, where a manifest GET counts as a pull.
interface LabelBudget {
  dockerHub: number;
  // By image and architecture.
  reads: Map<string, Promise<RemoteImage | null>>;
  // Every image whose labels this check wanted, read now or known: kept for the next, as a digest's build never moves.
  looked: Set<string>;
  ancestry: Map<string, Promise<boolean>>;
  // Each repository's tags, listed once a check, whichever containers run it.
  tagLists: Map<string, Promise<string[]>>;
}

// An image a container runs, by the name it was given.
interface ImageInUse {
  imageId: string;
  reference: ImageReference;
}

// What Docker knows of an image a container runs: the digests it was pulled by, when it was built, and the
// architecture it is for, which a registry's image is compared and read as. Null where Docker does not say: then
// the runner's own, as before platforms were compared.
interface RunningImage {
  digests: string[];
  builtAt: number | null;
  architecture: string | null;
}

const NOT_INSPECTED: RunningImage = { digests: [], builtAt: null, architecture: null };

export interface UpdateSummary {
  images: number;
  available: number;
  unknown: number;
}

const digestOf = (repositoryDigest: string) => repositoryDigest.slice(repositoryDigest.indexOf(DIGEST_SEPARATOR) + 1);

// An image's id is its configuration's digest, which is one platform's alone.
const resultKey = (imageId: string, reference: ImageReference) =>
  JSON.stringify([imageId, reference.registry, reference.repository, reference.tag]);
const labelKey = (reference: ImageReference, digest: string) =>
  JSON.stringify([reference.registry, reference.repository, digest]);

/**
 * Whether the image each container runs still is what its tag points to, as Watchtower and Diun
 * check: the registry's digest for the tag against the digests Docker recorded when it pulled
 * the image. Tracked by configured reference and immutable image id, so tags cannot borrow another tag’s result.
 * A different digest is an update only when the registry knows the image the container runs: an
 * image built here, under a name a public image also has, must never be "updated" to that one.
 */
export class ImageUpdateChecker {
  private readonly results = new Map<string, UpdateCheck>();
  // A newer image's labels, by its digest, then by the architecture they were read for: read once, whichever
  // containers wait for them.
  private readonly labels = new Map<string, Map<string | null, RemoteImage>>();
  private checking: Promise<UpdateSummary> | null = null;
  private checkedOnce = false;

  constructor(
    private readonly docker: Pick<DockerClient, "containerSummaries" | "inspect" | "inspectImage">,
    private readonly registry: Pick<RegistryClient, "digest" | "labels" | "tags">,
    private readonly clock: () => number = Date.now,
    // Who published a newer image, read only for the scopes a trust rule covers.
    private readonly provenance: ProvenanceSource | null = null,
    // Told as each batch of a check but its last is answered, so what is found shows while the rest are still asked.
    private readonly batchChecked: () => void = () => undefined,
  ) {}

  /** Null until checked, and for images that can't be: built here, pinned to a digest, or labelled off. */
  resultFor(imageId: string | undefined, configuredReference: string): UpdateCheck | null {
    const reference = configuredReference.startsWith(IMAGE_ID_PREFIX) ? null : parseImageReference(configuredReference);
    return imageId === undefined || reference === null
      ? null
      : (this.results.get(resultKey(imageId, reference)) ?? null);
  }

  /** A pull of this reference brought this very image: nothing newer waits, whatever the last check made of its tag. */
  confirmCurrent(imageId: string, configuredReference: string) {
    const reference = parseImageReference(configuredReference);
    const key = reference === null ? null : resultKey(imageId, reference);
    const known = key === null ? undefined : this.results.get(key);
    if (key === null || known === undefined) return;
    this.results.set(key, { ...known, status: UPDATE_STATUS.current, remote: null, reason: null });
  }

  /** One check at a time: the scheduled one and one asked for from the dashboard share a run. */
  checkAll(): Promise<UpdateSummary> {
    this.checking ??= this.checkEveryImage().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  /**
   * Only the images no check has looked at yet, such as the newer one a container was just made again on: checked at
   * once rather than within the hour. Whether there were any; none before the first check, which sees to them all.
   */
  async checkNew(): Promise<boolean> {
    if (!this.checkedOnce) return false;
    const unchecked = [...(await this.imagesInUse())].filter(([key]) => !this.results.has(key));
    await this.checkEach(unchecked);
    return unchecked.length > 0;
  }

  private async checkEveryImage(): Promise<UpdateSummary> {
    const startedAt = this.clock();
    const images = await this.imagesInUse();
    const { looked } = await this.checkEach([...images]);
    // What no container runs any more goes, but not what a check of new images found since this one began.
    for (const [key, result] of this.results) {
      if (!images.has(key) && result.checkedAt <= startedAt) this.results.delete(key);
    }
    const awaited = new Set(
      [...images].flatMap(([key, { reference }]) => {
        const digest = this.results.get(key)?.remoteDigest;
        return digest == null ? [] : [labelKey(reference, digest)];
      }),
    );
    for (const key of this.labels.keys()) if (!awaited.has(key) && !looked.has(key)) this.labels.delete(key);
    this.checkedOnce = true;
    const checked = [...this.results.values()];
    return {
      images: checked.length,
      available: checked.filter((result) => result.status === UPDATE_STATUS.available).length,
      unknown: checked.filter((result) => result.status === UPDATE_STATUS.unknown).length,
    };
  }

  // Repeated containers/aliases share one reference check; distinct tags on an image remain independent.
  private async imagesInUse(): Promise<Map<string, ImageInUse>> {
    const images = new Map<string, ImageInUse>();
    for (const summary of await this.docker.containerSummaries()) {
      if (summary.ImageID === undefined || summary.Labels?.[UPDATE_LABEL] === UPDATE_POLICY.off) continue;
      const reference = await this.referenceOf(summary);
      if (reference !== null)
        images.set(resultKey(summary.ImageID, reference), { imageId: summary.ImageID, reference });
    }
    return images;
  }

  private async checkEach(entries: readonly (readonly [string, ImageInUse])[]): Promise<LabelBudget> {
    const budget: LabelBudget = {
      dockerHub: REGISTRY.dockerHubLabelReads,
      reads: new Map(),
      looked: new Set(),
      ancestry: new Map(),
      tagLists: new Map(),
    };
    const local = new Map<string, Promise<RunningImage>>();
    for (let start = 0; start < entries.length; start += REGISTRY.concurrency) {
      await Promise.all(
        entries.slice(start, start + REGISTRY.concurrency).map(([key, { imageId, reference }]) => {
          let running = local.get(imageId);
          if (running === undefined) {
            running = this.runningImage(imageId).catch(() => NOT_INSPECTED);
            local.set(imageId, running);
          }
          return this.checkOne(key, imageId, reference, budget, running);
        }),
      );
      if (start + REGISTRY.concurrency < entries.length) this.batchChecked();
    }
    return budget;
  }

  // Docker lists a container by its image id once its tag points to a newer image; the name it
  // was created with is still in its configuration.
  private async referenceOf(summary: ContainerSummary): Promise<ImageReference | null> {
    const listed = summary.Image ?? "";
    if (!listed.startsWith(IMAGE_ID_PREFIX)) {
      return parseImageReference(listed);
    }
    const created = (await this.docker.inspect(summary.Id).catch(() => null))?.Config.Image ?? listed;
    return created.startsWith(IMAGE_ID_PREFIX) ? null : parseImageReference(created);
  }

  // The digests the image was pulled or pushed by: none for one built here and never pushed. An
  // image whose tag moved on to a newer one lost its digests (or, rebuilt over, is gone) in the
  // containerd image store, but there an image's id is the digest it was pulled by.
  private async runningImage(imageId: string): Promise<RunningImage> {
    const image = await this.docker.inspectImage(imageId);
    const builtAt = imageLabelsOf(image?.Config?.Labels ?? {}, image?.Created).createdAt;
    const architecture = image?.Architecture ?? null;
    const recorded = (image?.RepoDigests ?? []).map(digestOf);
    if (recorded.length > 0) {
      return { digests: recorded, builtAt, architecture };
    }
    const stillTagged = (image?.RepoTags ?? []).length > 0;
    return { digests: stillTagged ? [] : [imageId], builtAt, architecture };
  }

  private async statusOf(
    local: readonly string[],
    remoteDigest: string,
    reference: ImageReference,
    budget: LabelBudget,
  ) {
    if (local.includes(remoteDigest)) {
      return UPDATE_STATUS.current;
    }
    const known = await Promise.all(
      local.map((digest) => {
        const key = labelKey(reference, digest);
        let reading = budget.ancestry.get(key);
        if (reading === undefined) {
          reading = this.registry.digest({ ...reference, tag: digest }).then(
            () => true,
            () => false,
          );
          budget.ancestry.set(key, reading);
        }
        return reading;
      }),
    );
    return known.includes(true) ? UPDATE_STATUS.available : UPDATE_STATUS.unknown;
  }

  /**
   * What the newer image says it is, its variant for the architecture the running one is for, read once per digest
   * and architecture. A failed read is tried again at the next check, and past this check's Docker Hub budget it waits
   * for a later one.
   */
  private async remoteLabels(
    reference: ImageReference,
    digest: string,
    architecture: string | null,
    budget: LabelBudget,
  ) {
    const key = labelKey(reference, digest);
    budget.looked.add(key);
    const known = this.labels.get(key)?.get(architecture);
    if (known !== undefined) return known;
    const readKey = JSON.stringify([key, architecture]);
    const reading = budget.reads.get(readKey);
    if (reading !== undefined) return reading;
    const countsAsPull = reference.registry === REGISTRY.dockerHubHost;
    if (countsAsPull && budget.dockerHub <= 0) return null;
    if (countsAsPull) budget.dockerHub -= 1;
    const request = this.registry
      .labels(reference, digest, architecture)
      .catch(() => null)
      .then((labels) => {
        if (labels !== null) this.labels.set(key, new Map(this.labels.get(key)).set(architecture, labels));
        return labels;
      });
    budget.reads.set(readKey, request);
    return request;
  }

  /**
   * The newest tag on this one's line that is a different image from the one running. A newer tag that points at the
   * running image says it is that version, so nothing below it is newer. One built long before the running image is
   * of another line that only reads like this one (2026.04.20 beside 1.11.1, 20.04.1 beside 5.3.1): the next is
   * looked at. A list, or a newer tag's image, that cannot be read offers none.
   */
  private async newerTag(reference: ImageReference, running: RunningImage, budget: LabelBudget) {
    if (!isVersionTag(reference.tag)) return null;
    const repository = JSON.stringify([reference.registry, reference.repository]);
    let listing = budget.tagLists.get(repository);
    if (listing === undefined) {
      listing = this.registry.tags(reference).catch(() => []);
      budget.tagLists.set(repository, listing);
    }
    // ponytail: only the newest few are asked; more old builds than that above a real new version hide it.
    const candidates = newerTags(reference.tag, await listing).slice(0, REGISTRY.newerTagCandidates);
    for (const tag of candidates) {
      const digest = await this.registry.digest({ ...reference, tag }).catch(() => null);
      if (digest === null || running.digests.includes(digest)) return null;
      if (!(await this.builtLongBefore(reference, digest, running, budget))) return tag;
    }
    return null;
  }

  /**
   * Whether a newer tag's image was built so long before the running one that it is of another line. Only on what
   * both images say: where either build date is unknown, or cannot be read in this check, the tag decides.
   */
  private async builtLongBefore(reference: ImageReference, digest: string, running: RunningImage, budget: LabelBudget) {
    if (running.builtAt === null) return false;
    const builtAt = (await this.remoteLabels(reference, digest, running.architecture, budget))?.createdAt ?? null;
    return builtAt !== null && builtAt < running.builtAt - REGISTRY.newerTagBuildSlackMilliseconds;
  }

  /** Who published an image an update would bring, where a rule asks for proof; null where none does. */
  private async whoPublished(reference: ImageReference, digest: string): Promise<ImageProvenance | null> {
    const source = this.provenance;
    if (source === null || ruleForImage(source.policy(), reference) === null) return null;
    return source.read(reference, digest).catch(() => null);
  }

  private async checkOne(
    key: string,
    imageId: string,
    reference: ImageReference,
    budget: LabelBudget,
    image: Promise<RunningImage>,
  ) {
    // Docker not answering says nothing new: the last answer stays.
    const running = await image;
    const local = running.digests;
    if (local.length === 0) {
      return;
    }
    const checkedAt = this.clock();
    try {
      const remoteDigest = await this.registry.digest(reference);
      const status = await this.statusOf(local, remoteDigest, reference, budget);
      const remoteImage =
        status === UPDATE_STATUS.available
          ? await this.remoteLabels(reference, remoteDigest, running.architecture, budget)
          : null;
      // A tag's digest covers every platform, so a rebuild for another one moves it with nothing new for this one.
      const sameImage = remoteImage?.configDigest === imageId;
      const { configDigest: _configDigest, ...remote } = remoteImage ?? {};
      const offered = !sameImage && status === UPDATE_STATUS.available;
      const provenance = offered ? await this.whoPublished(reference, remoteDigest) : null;
      const newerTag = await this.newerTag(reference, running, budget);
      this.results.set(key, {
        status: sameImage ? UPDATE_STATUS.current : status,
        checkedAt,
        remoteDigest,
        remote: remoteImage === null || sameImage ? null : (remote as ImageLabels),
        reason: status === UPDATE_STATUS.unknown ? REGISTRY_MESSAGES.unknownImage : null,
        // Left out where nothing asked, so a check says exactly what it always did.
        ...(provenance === null ? {} : { provenance }),
        ...(newerTag === null ? {} : { newerTag }),
      });
    } catch (error) {
      // A registry that is down or private says nothing about the image; the last answer stays useful.
      const reason = describeError(error);
      const previous = this.results.get(key);
      this.results.set(
        key,
        previous === undefined
          ? { status: UPDATE_STATUS.unknown, checkedAt, remoteDigest: null, remote: null, reason }
          : { ...previous, reason },
      );
    }
  }
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, type FormEvent } from "react";
import { API_ROUTES, apiPath } from "../../../src/shared/api.js";
import { IMAGE_PROVENANCE } from "../../../src/shared/constants.js";
import { api } from "../api-client.js";
import { useConfirmBand } from "./confirm-band.js";
import { ErrorNotice, Loading } from "./common.js";
import { TEXT } from "../constants.js";
import { imageTrustQuery, type ImageTrustView } from "../queries.js";
import { SettingsFold } from "../pages/settings/settings-fold.js";

const text = TEXT.provenance;

const scopeOf = (rule: { registry: string; repository: string | null }) =>
  rule.repository === null ? rule.registry : `${rule.registry}/${rule.repository}`;

// Who is trusted, and where a signature is required, on the card's folded line.
function trustState(publishers: number, rules: number): string {
  if (publishers === 0) return TEXT.settingsPage.fold.none;
  const required = rules === 0 ? null : text.rulesCount(rules);
  return [text.publishersCount(publishers), required].filter((part) => part !== null).join(TEXT.separator);
}

/**
 * Who an admin trusts to publish an image, and where Autoheal waits for a signed one. Nothing here is secret: a
 * public key is what opens a signature, never what makes one.
 */
// Where a publisher's or a rule's question is drawn: beside its own row.
const publisherKey = (name: string) => `publisher ${name}`;
const ruleKey = (id: string) => `rule ${id}`;

export function ImageTrustCard() {
  const queryClient = useQueryClient();
  const asking = useConfirmBand();
  const trust = useQuery(imageTrustQuery);
  const refresh = () => queryClient.invalidateQueries({ queryKey: imageTrustQuery.queryKey });
  const addPublisher = useMutation({
    mutationFn: (body: { name: string; publicKey: string }) => api("POST", API_ROUTES.imageTrust, body),
    onSuccess: refresh,
  });
  const removePublisher = useMutation({
    mutationFn: (name: string) => api("DELETE", apiPath(API_ROUTES.imageTrustPublisher, { name })),
    onSuccess: refresh,
  });
  const addRule = useMutation({
    mutationFn: (body: { registry: string; repository: string | null; publishers: string[] }) =>
      api<{ id: string }>("POST", API_ROUTES.imageTrustRules, body),
    onSuccess: refresh,
  });
  const removeRule = useMutation({
    mutationFn: (ruleId: string) => api("DELETE", apiPath(API_ROUTES.imageTrustRule, { ruleId })),
    onSuccess: refresh,
  });
  const submitPublisher = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    addPublisher.mutate({
      name: String(form.get("name") ?? "").trim(),
      publicKey: String(form.get("publicKey") ?? "").trim(),
    });
    event.currentTarget.reset();
  };
  const submitRule = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    addRule.mutate({
      registry: String(form.get("registry") ?? "").trim(),
      repository: String(form.get("repository") ?? "").trim() || null,
      publishers: form.getAll("publishers").map(String),
    });
    event.currentTarget.reset();
  };
  const view: ImageTrustView | undefined = trust.data;
  const publishers = view?.publishers ?? [];
  const rules = view?.rules ?? [];
  return (
    <SettingsFold title={text.title} state={view === undefined ? null : trustState(publishers.length, rules.length)}>
      <p className="small muted">{text.explanation}</p>
      {view === undefined && (trust.error ? <ErrorNotice error={trust.error} /> : <Loading />)}
      {view !== undefined && publishers.length === 0 && <p className="muted">{text.none}</p>}
      {publishers.map((publisher) => (
        <Fragment key={publisher.name}>
          <div className="key-row">
            <span>{publisher.name}</span>
            <span className="small muted">{text.keyType(publisher.keyType)}</span>
            <button
              className="quiet danger"
              type="button"
              aria-label={text.removePublisherFor(publisher.name)}
              onClick={() => {
                asking.ask(
                  text.removePublisherConfirm(publisher.name),
                  text.removePublisherFor(publisher.name),
                  () => removePublisher.mutate(publisher.name),
                  { at: publisherKey(publisher.name) },
                );
              }}
            >
              {text.removePublisher}
            </button>
          </div>
          {asking.bandAt(publisherKey(publisher.name))}
        </Fragment>
      ))}
      <ErrorNotice error={addPublisher.error ?? removePublisher.error ?? addRule.error ?? removeRule.error} />
      <form className="step-form" onSubmit={submitPublisher} aria-label={text.addPublisher}>
        <h4>{text.addPublisher}</h4>
        <label>
          {text.publisherName}
          <input name="name" required maxLength={IMAGE_PROVENANCE.publisherNameLength} />
        </label>
        <label>
          {text.publisherKey}
          <textarea
            className="mono"
            name="publicKey"
            required
            rows={3}
            placeholder={text.publisherKeyPlaceholder}
            spellCheck={false}
            maxLength={IMAGE_PROVENANCE.publisherKeyLength}
          />
        </label>
        <button type="submit" disabled={addPublisher.isPending}>
          {text.addPublisher}
        </button>
      </form>
      <h4>{text.rules}</h4>
      {view !== undefined && rules.length === 0 && <p className="muted small">{text.noRules}</p>}
      {rules.map((rule) => (
        <Fragment key={rule.id}>
          <div className="key-row">
            <span className="mono">{scopeOf(rule)}</span>
            <span className="small muted">
              {rule.publishers.length === 0 ? text.anyPublisher : rule.publishers.join(TEXT.listComma)}
            </span>
            <button
              className="quiet danger"
              type="button"
              aria-label={text.removeRuleFor(scopeOf(rule))}
              onClick={() => {
                asking.ask(
                  text.removeRuleConfirm(scopeOf(rule)),
                  text.removeRuleFor(scopeOf(rule)),
                  () => removeRule.mutate(rule.id),
                  {
                    at: ruleKey(rule.id),
                  },
                );
              }}
            >
              {text.removeRule}
            </button>
          </div>
          {asking.bandAt(ruleKey(rule.id))}
        </Fragment>
      ))}
      {publishers.length > 0 && (
        <form className="step-form" onSubmit={submitRule} aria-label={text.addRule}>
          <label>
            {text.registry}
            <input name="registry" required placeholder={text.registryPlaceholder} />
          </label>
          <label>
            {text.repository}
            <input name="repository" placeholder={text.repositoryPlaceholder} />
          </label>
          <fieldset>
            <legend>{text.fromPublishers}</legend>
            {publishers.map((publisher) => (
              <label key={publisher.name}>
                <input type="checkbox" name="publishers" value={publisher.name} /> {publisher.name}
              </label>
            ))}
          </fieldset>
          <button type="submit" disabled={addRule.isPending}>
            {text.addRule}
          </button>
        </form>
      )}
    </SettingsFold>
  );
}

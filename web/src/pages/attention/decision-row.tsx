import { MaintenanceBadge } from "../../components/maintenance-dialog.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Link } from "react-router";
import {
  API_ROUTES,
  apiPath,
  type ContainerView,
  type HostView,
  type IncidentDetailView,
  type IncidentSummaryView,
} from "../../../../src/shared/api.js";
import {
  ACTION_ESCALATE,
  ACTION_RESTART,
  APPROVAL_DISMISS,
  INCIDENT_STATUS,
  OUTCOMES,
  RESTART_CHOICE,
} from "../../../../src/shared/constants.js";
import { incidentHandable, incidentItem, startDrag } from "../../agent-dispatch.js";
import { api } from "../../api-client.js";
import { ErrorNotice } from "../../components/common.js";
import { LatestJob } from "../../components/container-actions.js";
import { BAND_TONE, ConfirmBand, FACT_TONE } from "../../components/confirm-band.js";
import { Icon } from "../../components/icons.js";
import { approvalOf, incidentLink, incidentQuery, useApproval, useLeaveIt } from "../../components/incident-parts.js";
import { TEXT } from "../../constants.js";
import { timeAgo } from "../../format.js";
import { type HandOver, Grip } from "./attention-parts.js";
import { UpdateTile } from "./update-rows.js";

// Why it waits for a person, in a sentence: the rule asked first, Ollama handed it over, or what went wrong.
function reasonOf(incident: IncidentSummaryView, detail: IncidentDetailView | undefined): string {
  const text = TEXT.attention;
  const outcome = detail?.outcome ?? null;
  // A person's choice was carried out and did not hold: what happened is why it waits again.
  if (outcome !== null && (detail?.approvals.length ?? 0) > 0) {
    return outcome;
  }
  if (incident.action === ACTION_ESCALATE) {
    return text.handedOver;
  }
  const target = incident.target ?? incident.containerName;
  if (outcome === OUTCOMES.asksFirst(target)) {
    const suggestion = incident.action === ACTION_RESTART ? text.suggestsRestart : text.suggestsDependency(target);
    return `${suggestion} ${text.ruleAsksFirst}`;
  }
  return outcome ?? "";
}

// Its failures are neither handled nor told from now on, and this one is left as it is.
function useStopWatching(incident: IncidentSummaryView) {
  const queryClient = useQueryClient();
  const decide = useApproval(incident.id);
  const stop = useMutation({
    mutationFn: async () => {
      await api("PUT", apiPath(API_ROUTES.containerControls, { hostId: incident.hostId }), {
        names: [incident.containerName],
        restart: RESTART_CHOICE.ignore,
      });
      await decide.mutateAsync({ choice: APPROVAL_DISMISS });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["containers"] }),
  });
  return stop;
}

export function DecisionRow({
  incident,
  host,
  container,
  onHandOver,
}: {
  incident: IncidentSummaryView;
  host: HostView | undefined;
  container: ContainerView | undefined;
  onHandOver: HandOver;
}) {
  const detail = useQuery(incidentQuery(incident.id));
  const decide = useApproval(incident.id);
  const stopWatching = useStopWatching(incident);
  // It changes what happens to every later failure, not only this one: asked first.
  const [askingStopWatching, setAskingStopWatching] = useState(false);
  const leave = useLeaveIt(decide, incident, container);
  const busy = decide.isPending || leave.stopping;
  const nameId = useId();
  const text = TEXT.attention;
  const escalated = incident.action === ACTION_ESCALATE;
  const decidable = incident.status === INCIDENT_STATUS.awaitingApproval;
  const handable = decidable && incidentHandable(host, container);
  const item = incidentItem(incident.id);
  const used = host?.restartBudget[incident.containerName] ?? 0;
  const approve = () => decide.mutate(approvalOf(incident));
  const tone = escalated ? "danger" : "warning";
  const facts = [
    `${text.happened[incident.trigger]} ${timeAgo(incident.detectedAt)}`,
    reasonOf(incident, detail.data),
    escalated ? "" : text.restartsUsed(used),
  ].filter(Boolean);
  const classes = ["update-row", "place-row", `tone-${tone}`, handable ? "handable" : ""];
  return (
    <li
      className={classes.filter(Boolean).join(" ")}
      aria-labelledby={nameId}
      draggable={handable}
      onDragStart={handable ? (event) => startDrag(event, item, new Set()) : undefined}
    >
      {handable && <Grip />}
      <UpdateTile icon="alert" tone={tone} />
      <div className="update-what">
        <div className="row-title">
          <span className={`row-tag tone-${tone}`}>{escalated ? text.tags.escalated : text.tags.decide}</span>
          <h3 id={nameId} className="mono">
            {incident.containerName}
          </h3>
          <MaintenanceBadge hostId={incident.hostId} containerName={incident.containerName} />
        </div>
        <p className="row-detail">
          {facts.join(TEXT.separator)}
          {TEXT.separator}
          <Link to={incidentLink(incident.id)}>{text.seeWhy}</Link>
        </p>
        {leave.job !== undefined && <LatestJob job={leave.job} />}
        {leave.question}
        {askingStopWatching && (
          <ConfirmBand
            title={text.stopWatchingAsk.title(incident.containerName)}
            tone={BAND_TONE.warning}
            icon="eyeSlashed"
            facts={[
              { tone: FACT_TONE.goes, fact: text.stopWatchingAsk.ignored },
              { tone: FACT_TONE.now, fact: text.stopWatchingAsk.dismissed },
              { tone: FACT_TONE.kept, fact: text.stopWatchingAsk.kept },
            ]}
            warning={text.stopWatchingAsk.means}
            confirmLabel={text.stopWatchingAsk.button}
            onCancel={() => setAskingStopWatching(false)}
            onConfirm={() => {
              setAskingStopWatching(false);
              stopWatching.mutate();
            }}
          />
        )}
        <ErrorNotice error={decide.error ?? leave.error ?? stopWatching.error} />
      </div>
      {decidable && (
        <span className="row-actions">
          <button type="button" className={escalated ? undefined : "primary"} disabled={busy} onClick={approve}>
            {escalated ? text.restartIt : text.approve}
          </button>
          <button type="button" disabled={busy} onClick={leave.run}>
            {leave.looping ? text.stopIt : text.leave}
          </button>
          {escalated && (
            <button
              type="button"
              className="quiet"
              disabled={stopWatching.isPending}
              onClick={() => setAskingStopWatching(true)}
            >
              {text.stopWatching}
            </button>
          )}
          {handable && (
            <button type="button" className="agent-button" onClick={() => onHandOver([item])}>
              <Icon name="zap" />
              {text.agent.handOver}
            </button>
          )}
        </span>
      )}
    </li>
  );
}

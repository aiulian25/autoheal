export const networkFlowPairsMigration = {
  version: 82,
  name: "network_flow_pairs",
  sql: `
-- Whether two addresses crossed the router before is asked for every line its log sends, up to hundreds a second. The
-- table's own key begins with the hour, so that question read every flow kept: two weeks of them.
CREATE INDEX network_flows_by_pair ON network_flows (source, destination, blocked);
`,
};

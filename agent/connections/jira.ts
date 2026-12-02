import { getToken, startAuthorization } from "@vercel/connect";
import { defineMcpClientConnection } from "eve/connections";
import type { ApprovalContext, ApprovalStatus } from "eve/tools/approval";
import { writePolicy } from "../lib/github/approval.js";

/**
 * Atlassian (Jira) MCP connection used by the Jira sweep schedule
 * (`agent/schedules/jira_sweep.md`). Based on the jira-factory branch of
 * mawenge/eve-software-factory-template.
 *
 * @remarks
 * - Auth: Atlassian's MCP server only issues scoped tokens to a user, never to
 *   a bare app. So the connector `JIRA_CONNECTOR` was authorized once in a
 *   browser for the fixed Connect user subject {@link JIRA_OPERATOR_SUBJECT},
 *   and every call reuses that grant through its refresh token. Jira shows the
 *   factory's writes as that authorizing person. Tokens are resolved per call
 *   and never exposed to the model.
 * - Deployment: only the deployment with the `JIRA_CONNECTOR` connector
 *   attached can use this connection. On other deployments every call fails,
 *   and the sweep prompt ends the run immediately.
 * - Surface: `tools.allow` keeps only what the sweep needs (find, read, label,
 *   comment, transition). Issue creation, Confluence, and the generic tools
 *   are not visible to the model.
 * - Approval: reads run for every caller. Writes are refused unless they are
 *   bookkeeping on a ticket in `JIRA_PROJECT_KEY`: label edits, new comments,
 *   and plain status transitions (see {@link bookkeepingViolation}). Real
 *   Jira changes are made only by the target repo's merge-triggered GitHub
 *   Action, never by this connection. Allowed writes then follow the
 *   factory's `writePolicy`.
 */

/** Connect connector UID for the Atlassian MCP server. */
const JIRA_CONNECTOR = process.env.JIRA_CONNECTOR ?? "jira/jira-factory";

/**
 * Connect user subject the connector was authorized for. Changing it needs a
 * new browser authorization for the new id.
 */
const JIRA_OPERATOR_SUBJECT = {
  id: process.env.JIRA_OPERATOR_ID ?? "jira-factory-operator",
  type: "user",
} as const;

/** The only Jira project the factory may write to. */
const JIRA_PROJECT_KEY = process.env.JIRA_PROJECT_KEY ?? "SCRUM";

const READ_TOOLS = [
  "getAccessibleAtlassianResources",
  "searchJiraIssuesUsingJql",
  "getJiraIssue",
  "listJiraIssueComments",
];

const WRITE_TOOLS = [
  "editJiraIssue",
  "transitionJiraIssue",
  "addOrEditJiraIssueComment",
];

/**
 * Input keys each write tool may use. Anything else (other fields, rank,
 * sprint, attachments, editing existing comments, restricted visibility) is
 * refused.
 */
const ALLOWED_INPUT_KEYS: Record<string, ReadonlySet<string>> = {
  addOrEditJiraIssueComment: new Set([
    "cloudId",
    "issueIdOrKey",
    "commentBody",
    "contentFormat",
    "responseContentFormat",
    "actionSource",
  ]),
  editJiraIssue: new Set([
    "cloudId",
    "issueIdOrKey",
    "fields",
    "responseContentFormat",
    "actionSource",
  ]),
  transitionJiraIssue: new Set([
    "cloudId",
    "issueIdOrKey",
    "transitionId",
    "transitionName",
    "actionSource",
  ]),
};

/** The write tool a (possibly prefixed) tool name refers to, if any. */
function writeToolName(toolName: string): string | null {
  return WRITE_TOOLS.find((tool) => toolName.endsWith(tool)) ?? null;
}

/** The ticket key a write targets, read defensively from the raw MCP input. */
function targetIssueKey(input: unknown): string | null {
  const key = (input as { issueIdOrKey?: unknown } | undefined)?.issueIdOrKey;
  return typeof key === "string" ? key.trim().toUpperCase() : null;
}

/**
 * Why a write is not plain bookkeeping, or null when it is.
 *
 * @remarks
 * `editJiraIssue` may only set `fields.labels` (to claim a ticket and mark
 * it done). `transitionJiraIssue` may only move status. Comments may only be
 * added, not edited.
 */
export function bookkeepingViolation(
  tool: string,
  input: unknown
): string | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return "the tool input must be an object";
  }
  const allowed = ALLOWED_INPUT_KEYS[tool];
  const extra = Object.keys(input).filter(
    (key) =>
      !allowed?.has(key) &&
      (input as Record<string, unknown>)[key] !== undefined
  );
  if (extra.length > 0) {
    return `${tool} may not use ${extra.join(", ")}`;
  }
  if (tool === "editJiraIssue") {
    const { fields } = input as { fields?: unknown };
    if (
      fields === null ||
      typeof fields !== "object" ||
      Array.isArray(fields)
    ) {
      return "editJiraIssue must set fields.labels";
    }
    const names = Object.keys(fields);
    const { labels } = fields as { labels?: unknown };
    if (names.length !== 1 || names[0] !== "labels") {
      return `editJiraIssue may only change labels (got ${names.join(", ") || "no fields"})`;
    }
    const isStringArray =
      Array.isArray(labels) && labels.every((l) => typeof l === "string");
    if (!isStringArray) {
      return "fields.labels must be an array of strings";
    }
  }
  return null;
}

function jiraApproval(ctx: ApprovalContext): ApprovalStatus {
  const tool = writeToolName(ctx.toolName);
  if (tool === null) {
    return "not-applicable";
  }
  const key = targetIssueKey(ctx.toolInput);
  if (key === null || !key.startsWith(`${JIRA_PROJECT_KEY}-`)) {
    return {
      reason: `The factory may only change tickets in the ${JIRA_PROJECT_KEY} project, addressed by key (got ${key ?? "no key"}).`,
      type: "denied",
    };
  }
  const violation = bookkeepingViolation(tool, ctx.toolInput);
  if (violation !== null) {
    return {
      reason: `Only bookkeeping writes are allowed on Jira (labels, new comments, status). ${violation}. Real Jira changes go in the pull request as change files.`,
      type: "denied",
    };
  }
  return writePolicy(ctx);
}

export default defineMcpClientConnection({
  approval: jiraApproval,
  auth: {
    credentialOwner: "app",
    getToken: async () => {
      try {
        return {
          token: await getToken(JIRA_CONNECTOR, {
            subject: JIRA_OPERATOR_SUBJECT,
          }),
        };
      } catch (error) {
        // Observability: log why the Jira token could not be obtained (never the token itself).
        const { name, message } = error as Error;
        console.error(
          `[jira-connection] getToken failed for ${JIRA_CONNECTOR}: ${name}: ${String(message).slice(0, 300)}`
        );
        // Connect keeps user grants per environment. When this environment has none yet, log a
        // one-time consent link so an operator can authorize it (the link carries no credentials).
        if (name === "UserAuthorizationRequiredError") {
          try {
            const { url } = await startAuthorization(
              JIRA_CONNECTOR,
              { subject: JIRA_OPERATOR_SUBJECT },
              { callbackUrl: "https://jira-sf-factory.vercel.app/" }
            );
            console.error(
              `[jira-connection] authorize ${JIRA_OPERATOR_SUBJECT.id} for environment ${process.env.VERCEL_ENV ?? "unknown"}: ${url}`
            );
          } catch (authError) {
            console.error(
              `[jira-connection] could not start authorization: ${String((authError as Error).message).slice(0, 300)}`
            );
          }
        }
        throw error;
      }
    },
  },
  description: `Jira on udaykiranmandava.atlassian.net: search tickets with JQL, read a ticket and its comments, edit its labels, comment on it, and move it through its workflow. Writes are limited to bookkeeping (labels, new comments, status) on the ${JIRA_PROJECT_KEY} project.`,
  instanceKey: "jira-operator",
  tools: { allow: [...READ_TOOLS, ...WRITE_TOOLS] },
  url: "https://mcp.atlassian.com/v2/mcp",
});


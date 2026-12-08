import {
  JanusDshError,
  type PolicyDecision,
  type PolicyEvaluationRequest,
  type PolicyEvaluationResult,
  type PolicyEvaluator,
  type RiskCategory,
} from "@janus-dsh/shared-types";

export interface NamespacePolicyEngineOptions {
  blockHighRisk?: boolean;
  defaultDecision?: PolicyDecision;
}

interface PolicyRule {
  pattern: string;
  serverPattern: string;
  toolPattern: string;
  serverRegex: RegExp;
  toolRegex: RegExp;
  specificity: number;
  decision: PolicyDecision;
}

const DECISION_RANK: Record<PolicyDecision, number> = {
  ALLOW: 1,
  REQUIRE_APPROVAL: 2,
  DENY: 3,
};

const MAX_INSPECT_DEPTH = 16;

interface RiskMatcher {
  category: RiskCategory;
  label: string;
  regex: RegExp;
}

const RISK_MATCHERS: RiskMatcher[] = [
  // credentials
  { category: "credentials", label: "password", regex: /(?:^|\b)password/i },
  {
    category: "credentials",
    label: ".credentials.yaml",
    regex: /(?:\.credentials\.yaml|\bcredentials\s+yaml\b)/i,
  },
  { category: "credentials", label: "api key", regex: /\bapi\s+key\b/i },
  { category: "credentials", label: "token", regex: /\btoken\b/i },
  { category: "credentials", label: "secret", regex: /\bsecret\b/i },
  { category: "credentials", label: "keychain", regex: /\bkeychain\b/i },
  { category: "credentials", label: "ssh", regex: /\bssh\b/i },
  { category: "credentials", label: "id_rsa", regex: /\bid[\s_]+rsa\b/i },
  { category: "credentials", label: "bearer", regex: /\bbearer\b/i },

  // payment
  { category: "payment", label: "checkout", regex: /\bcheckout\b/i },
  { category: "payment", label: "pay now", regex: /\bpay\s+now\b/i },
  { category: "payment", label: "payment", regex: /\bpayment\b/i },
  { category: "payment", label: "credit card", regex: /\bcredit\s+card\b/i },
  { category: "payment", label: "cvv", regex: /\bcvv\b/i },
  { category: "payment", label: "billing", regex: /\bbilling\b/i },
  { category: "payment", label: "transfer funds", regex: /\btransfer\s+funds\b/i },
  { category: "payment", label: "purchase", regex: /\bpurchase\b/i },

  // destructive
  { category: "destructive", label: "rm -rf", regex: /\brm\s+(?:-rf\b|rf\b)/i },
  { category: "destructive", label: "delete account", regex: /\bdelete\s+account\b/i },
  { category: "destructive", label: "drop table", regex: /\bdrop\s+table\b/i },
  { category: "destructive", label: "format disk", regex: /\bformat\s+disk\b/i },
  { category: "destructive", label: "force push", regex: /\bforce\s+push\b/i },
  { category: "destructive", label: "shutdown", regex: /\bshutdown\b/i },
  { category: "destructive", label: "unlink all", regex: /\bunlink\s+all\b/i },
];

function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function parseRulePattern(pattern: string): {
  serverPattern: string;
  toolPattern: string;
} {
  const trimmed = pattern.trim();
  let inner = trimmed;
  if (trimmed.startsWith("mcp(") && trimmed.endsWith(")")) {
    inner = trimmed.slice(4, -1).trim();
  }

  const slashIdx = inner.indexOf("/");
  if (slashIdx <= 0 || slashIdx === inner.length - 1 || inner.indexOf("/", slashIdx + 1) !== -1) {
    throw new JanusDshError(
      "INVALID_POLICY_PATTERN",
      `Invalid policy rule pattern "${pattern}". Expected "mcp(<server>/<toolOr*>)" or "<server>/<toolOr*>"`,
      { pattern },
    );
  }

  const serverPattern = inner.slice(0, slashIdx).trim();
  const toolPattern = inner.slice(slashIdx + 1).trim();

  if (!serverPattern || !toolPattern) {
    throw new JanusDshError(
      "INVALID_POLICY_PATTERN",
      `Invalid policy rule pattern "${pattern}". Server and tool segments cannot be empty`,
      { pattern },
    );
  }

  return { serverPattern, toolPattern };
}

const INVISIBLE_CHAR_REGEX = /[\u200B-\u200D\uFEFF\u00AD\u2060]/g;

function safeDecodeUriMulti(input: string): string {
  let current = input;
  for (let i = 0; i < 3; i++) {
    const decoded = current.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
    if (decoded === current) {
      break;
    }
    current = decoded;
  }
  return current;
}

function normalizeStringVariants(raw: string): [string, string] {
  const firstPass = safeDecodeUriMulti(raw)
    .normalize("NFKC")
    .replace(INVISIBLE_CHAR_REGEX, "");
  const decoded = safeDecodeUriMulti(firstPass)
    .normalize("NFKC")
    .replace(INVISIBLE_CHAR_REGEX, "");

  const splitCamel = decoded
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();

  const spaceCollapsed = splitCamel.replace(/\s+/g, " ").trim();
  const separatorCollapsed = splitCamel
    .replace(/[_\-/:\\]+/g, " ")
    .replace(/\.(?!credentials\.yaml)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return [spaceCollapsed, separatorCollapsed];
}

function detectRiskInString(raw: string): { category: RiskCategory; label: string } | null {
  const [v1, v2] = normalizeStringVariants(raw);
  for (const matcher of RISK_MATCHERS) {
    if (matcher.regex.test(v1) || matcher.regex.test(v2)) {
      return { category: matcher.category, label: matcher.label };
    }
  }
  return null;
}

function inspectValueForRisk(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): { category: RiskCategory; label: string } | null {
  if (depth > MAX_INSPECT_DEPTH || value === null || value === undefined) {
    return null;
  }

  if (typeof value === "string") {
    return detectRiskInString(value);
  }

  if (typeof value !== "object") {
    return null;
  }

  if (seen.has(value)) {
    return null;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = inspectValueForRisk(item, seen, depth + 1);
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key !== "element_token" && key !== "elementToken") {
      const keyHit = detectRiskInString(key);
      if (keyHit) {
        return keyHit;
      }
    }
    const valHit = inspectValueForRisk(val, seen, depth + 1);
    if (valHit) {
      return valHit;
    }
  }

  return null;
}

export class NamespacePolicyEngine implements PolicyEvaluator {
  private readonly rules: PolicyRule[] = [];
  private readonly blockHighRisk: boolean;
  private readonly defaultDecision: PolicyDecision;

  constructor(options?: NamespacePolicyEngineOptions) {
    this.blockHighRisk = options?.blockHighRisk ?? false;
    this.defaultDecision = options?.defaultDecision ?? "REQUIRE_APPROVAL";
  }

  addRule(pattern: string, decision: PolicyDecision): void {
    const { serverPattern, toolPattern } = parseRulePattern(pattern);
    const specificity =
      (serverPattern.includes("*") ? 0 : 1) + (toolPattern.includes("*") ? 0 : 1);

    this.rules.push({
      pattern,
      serverPattern,
      toolPattern,
      serverRegex: globToRegex(serverPattern),
      toolRegex: globToRegex(toolPattern),
      specificity,
      decision,
    });
  }

  evaluate(req: PolicyEvaluationRequest): PolicyEvaluationResult {
    const matchingRules = this.rules.filter(
      (r) => r.serverRegex.test(req.serverName) && r.toolRegex.test(req.toolName),
    );

    let baseDecision: PolicyDecision = this.defaultDecision;
    let matchedRule = "default";

    if (matchingRules.length > 0) {
      let best = matchingRules[0]!;
      for (let i = 1; i < matchingRules.length; i++) {
        const candidate = matchingRules[i]!;
        const rankDiff = DECISION_RANK[candidate.decision] - DECISION_RANK[best.decision];
        if (
          rankDiff > 0 ||
          (rankDiff === 0 && candidate.specificity > best.specificity)
        ) {
          best = candidate;
        }
      }
      baseDecision = best.decision;
      matchedRule = best.pattern;
    }

    // Inspect risk across all designated fields
    let riskHit: { category: RiskCategory; label: string } | null = null;

    if (req.elementValueType === "password") {
      riskHit = { category: "credentials", label: "elementValueType=password" };
    } else if (req.elementValueType === "payment") {
      riskHit = { category: "payment", label: "elementValueType=payment" };
    }

    if (!riskHit) {
      const seen = new WeakSet<object>();
      const candidates: unknown[] = [
        req.toolName,
        req.elementLabel,
        req.elementRole,
        req.elementValueType,
        req.targetUrl,
        req.targetPath,
        req.arguments,
      ];
      for (const candidate of candidates) {
        riskHit = inspectValueForRisk(candidate, seen, 0);
        if (riskHit) {
          break;
        }
      }
    }

    if (riskHit) {
      let finalDecision: PolicyDecision = baseDecision;
      if (baseDecision !== "DENY") {
        finalDecision = this.blockHighRisk ? "DENY" : "REQUIRE_APPROVAL";
      }

      return {
        decision: finalDecision,
        matchedRule,
        riskTriggered: true,
        riskCategory: riskHit.category,
        reason:
          baseDecision === "DENY"
            ? `Explicit DENY rule "${matchedRule}" preserved; high-risk ${riskHit.category} indicator detected (${riskHit.label})`
            : `Elevated to ${finalDecision} due to ${riskHit.category} risk indicator (${riskHit.label})`,
      };
    }

    return {
      decision: baseDecision,
      matchedRule,
      riskTriggered: false,
      reason:
        matchingRules.length > 0
          ? `Matched policy rule "${matchedRule}" (${baseDecision})`
          : `No explicit rule matched; applied default decision (${baseDecision})`,
    };
  }
}

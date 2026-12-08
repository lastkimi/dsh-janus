import type { CuaEnvironmentDriver, PtcStepAction } from "@janus-dsh/shared-types";

export interface DomVerificationResult {
  passed: boolean;
  consoleErrors: string[];
  failedRequests: number;
  matchedAssertions: number;
  failures: string[];
}

export class LiveDomVerifyChannel {
  private readonly env: CuaEnvironmentDriver;

  constructor(env: CuaEnvironmentDriver) {
    this.env = env;
  }

  verify(
    windowId: string,
    assertion: Extract<PtcStepAction, { kind: "dom_verify" }>,
  ): DomVerificationResult {
    const diag = this.env.getDomDiagnostics(windowId);
    const failures: string[] = [];
    let matchedAssertions = 0;

    if (assertion.expectedUrlPrefix !== undefined) {
      if (diag.url.startsWith(assertion.expectedUrlPrefix)) {
        matchedAssertions += 1;
      } else {
        failures.push(
          `Expected URL to start with "${assertion.expectedUrlPrefix}", got "${diag.url}"`,
        );
      }
    }

    if (assertion.expectedSelectorText !== undefined) {
      for (const [selector, expectedText] of Object.entries(assertion.expectedSelectorText)) {
        const actualText = diag.selectorText[selector];
        if (actualText === expectedText) {
          matchedAssertions += 1;
        } else {
          failures.push(
            `Expected selector "${selector}" text "${expectedText}", got ${
              actualText === undefined ? "undefined" : `"${actualText}"`
            }`,
          );
        }
      }
    }

    if (assertion.requireZeroConsoleErrors) {
      if (diag.consoleErrors.length === 0) {
        matchedAssertions += 1;
      } else {
        failures.push(
          `Expected zero console errors, found ${diag.consoleErrors.length}: ${diag.consoleErrors.join("; ")}`,
        );
      }
    }

    if (assertion.requireZeroFailedRequests) {
      if (diag.failedRequests === 0) {
        matchedAssertions += 1;
      } else {
        failures.push(`Expected zero failed requests, found ${diag.failedRequests}`);
      }
    }

    return {
      passed: failures.length === 0,
      consoleErrors: [...diag.consoleErrors],
      failedRequests: diag.failedRequests,
      matchedAssertions,
      failures,
    };
  }
}

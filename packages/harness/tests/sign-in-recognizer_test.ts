// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  createGuidedPromptTracker,
  extractUrls,
  isHttpsUrl,
  normalizeTerminalOutput,
  recognizeCodePromptSignIn as recognizeCodePrompt,
  recognizeGoogleOAuthSignIn,
} from "../sign-in-recognizer.ts";

const enc = (text: string) => new TextEncoder().encode(text);

Deno.test("isHttpsUrl requires a parseable HTTPS URL", () => {
  for (
    const url of [
      "https://sso.example.org/oauth/authorize",
      "https://accounts.google.com/o/oauth2/auth",
      "HTTPS://auth.example.test/sign-in",
    ]
  ) assertEquals(isHttpsUrl(url), true, url);
  for (
    const url of [
      "http://sso.example.org/oauth/authorize",
      "javascript:void(0)",
      "file:///home/example",
      "https://",
      "not a URL",
    ]
  ) assertEquals(isHttpsUrl(url), false, url);
});

Deno.test("normalizeTerminalOutput extracts deduplicated OSC-8 links and strips ANSI/control sequences", () => {
  const url =
    "https://auth.example.test/oauth/authorize?code=true&client_id=abc&state=xyz";
  const raw =
    `\x1b[?25l\x1b[32mOpen:\x1b[0m \x1b]8;id=1;${url}\x07Click here\x1b]8;;\x07\r\n` +
    `Again: \x1b]8;;${url}\x1b\\Link\x1b]8;;\x1b\\\r` +
    `Prompt\t>\x00\x07\x1b(B\n`;
  const normalized = normalizeTerminalOutput(raw);
  assertEquals(normalized.links, [url]);
  assertEquals(normalized.text, "Open: Click here\nAgain: Link\nPrompt\t>\n");
});

Deno.test("extractUrls prefers OSC-8 links and unwraps 80-column wrapped plain URLs", () => {
  const oscUrl = "https://auth.example.test/oauth/authorize?state=osc-1";
  const wrappedText = [
    "Browser didn't open? Use the url below to sign in:",
    "",
    "https://auth.example.test/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9",
    "-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fconsole.anthrop",
    "ic.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key&state=abc_123",
    "",
    "Paste code here if prompted >",
  ].join("\n");
  const expectedWrapped =
    "https://auth.example.test/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9" +
    "-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fconsole.anthrop" +
    "ic.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key&state=abc_123";

  assertEquals(extractUrls(wrappedText, []), [expectedWrapped]);
  assertEquals(extractUrls(wrappedText, [oscUrl]), [oscUrl, expectedWrapped]);
  // Deduplicates when OSC-8 link matches unwrapped plain URL.
  assertEquals(extractUrls(wrappedText, [expectedWrapped]), [expectedWrapped]);
});

Deno.test("extractUrls rejoins the narrow sign-in URL across the host and query", () => {
  const text = [
    "If the browser didn't open, visit: https://login",
    ".example/cai/oauth/authorize?code=true&client_id=9d1c",
    "de&redirect_uri=https%3A%2F%2Fplatform.login.example",
    "%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api",
    "_key&code_challenge=swICZWh9wolW&state=riwq0FwUfQ",
    "Paste code here if prompted >",
  ].join("\n");
  assertEquals(extractUrls(text, []), [
    "https://login.example/cai/oauth/authorize?code=true&client_id=9d1cde" +
    "&redirect_uri=https%3A%2F%2Fplatform.login.example%2Foauth%2Fcode%2Fcallback" +
    "&scope=org%3Acreate_api_key&code_challenge=swICZWh9wolW&state=riwq0FwUfQ",
  ]);
});

Deno.test("extractUrls joins a short query continuation and stops at terminal prose", () => {
  const url = "https://sso.example.org/?state=";
  assertEquals(
    extractUrls(`${url}\nabc123\nLoading...\nPaste code here >`, []),
    [`${url}abc123`],
  );
  assertEquals(
    extractUrls(`${url}abc123\nLoading...\nPaste code here >`, []),
    [`${url}abc123`],
  );
});

Deno.test("code prompt prefers the sign-in cue to unrelated links", () => {
  const url = "https://sso.example.org/oauth/authorize?state=fixture";
  const text = [
    "Documentation: https://auth.example.test/help",
    "If the browser didn't open, visit:",
    url,
    "Support: https://auth.example.test/support",
    "Paste code here >",
    "https://auth.example.test/after-prompt",
  ].join("\n");

  assertEquals(recognizeCodePrompt(text, []), {
    kind: "ready",
    url,
    inputKind: "code",
  });
});

Deno.test("code prompt uses the last HTTPS URL before the prompt without a cue", () => {
  const url = "https://sso.example.org/authorize";
  const text = [
    url,
    "https://auth.example.test/help",
    url,
    "Paste code here >",
    "https://auth.example.test/after-prompt",
  ].join("\n");
  assertEquals(recognizeCodePrompt(text, []), {
    kind: "ready",
    url,
    inputKind: "code",
  });
  assertEquals(
    recognizeCodePrompt(
      "Paste code here >\nhttps://auth.example.test/after",
      [],
    ),
    { kind: "starting" },
  );
});

Deno.test("code prompt prefers a valid OSC-8 destination to a displayed URL", () => {
  const url = "https://sso.example.org/oauth/authorize?state=osc";
  assertEquals(
    recognizeCodePrompt(
      "Visit: https://auth.example.test/displayed\nPaste code here >",
      ["http://idp.example.org/insecure", url],
    ),
    { kind: "ready", url, inputKind: "code" },
  );
});

Deno.test("code prompt recognizes ready state, a wrapped URL, invalid code, starting, and interactive", () => {
  const url =
    "https://auth.example.test/oauth/authorize?code=true&client_id=abc&state=123";
  assertEquals(
    recognizeCodePrompt(
      "Opening browser...\nPaste code here if prompted > ",
      [url],
    ),
    { kind: "ready", url, inputKind: "code" },
  );

  // Wrapped plain URL without OSC-8 and shorter prompt variant.
  const consoleUrl =
    "https://console.anthropic.com/oauth/authorize?code=true&state=very_long_state_token_1234567890";
  const wrapped =
    "https://console.anthropic.com/oauth/authorize?code=true&state=very_long_state_\n" +
    "token_1234567890\n\nPaste code here >";
  assertEquals(
    recognizeCodePrompt(wrapped, []),
    { kind: "ready", url: consoleUrl, inputKind: "code" },
  );

  // Invalid code feedback returns ready with error.
  assertEquals(
    recognizeCodePrompt(
      `${url}\nPaste code here if prompted >\nInvalid code. Please make sure the full code was copied.\nPaste code here if prompted >`,
      [],
    ),
    {
      kind: "ready",
      url,
      inputKind: "code",
      error: "Invalid code. Please make sure the full code was copied.",
    },
  );

  // URL without prompt stays starting.
  assertEquals(
    recognizeCodePrompt(`Open ${url}\nLoading...`, []),
    { kind: "starting" },
  );

  // Unexpected interactive / fatal markers reveal terminal.
  for (
    const marker of [
      "Press Enter to finish.",
      "Select login method:\n1. Account",
      "Choose the text style that looks best",
      "Login failed: network error",
      "Already logged in as user@example.com",
    ]
  ) {
    assertEquals(
      recognizeCodePrompt(marker, []),
      { kind: "interactive" },
      marker,
    );
  }
});

Deno.test("recognizeGoogleOAuthSignIn recognizes callback-url, code, starting, and interactive states", () => {
  const googleUrl =
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=tool&redirect_uri=http%3A%2F%2Flocalhost%3A8085";

  assertEquals(
    recognizeGoogleOAuthSignIn(
      `Open this URL:\n${googleUrl}\nThen manually copy the URL you get redirected to and paste it below:`,
      [],
    ),
    { kind: "ready", url: googleUrl, inputKind: "callback-url" },
  );

  assertEquals(
    recognizeGoogleOAuthSignIn(
      `Open this URL:\n${googleUrl}\nEnter the authorization code:`,
      [],
    ),
    { kind: "ready", url: googleUrl, inputKind: "code" },
  );

  assertEquals(
    recognizeGoogleOAuthSignIn(`Starting OAuth...\n${googleUrl}\n`, []),
    { kind: "starting" },
  );

  for (
    const marker of [
      "Press Enter to continue",
      "Select login method:\n1. Browser",
      "OAuth callback error: access_denied",
      "OAuth setup failed: port unavailable",
    ]
  ) {
    assertEquals(
      recognizeGoogleOAuthSignIn(marker, []),
      { kind: "interactive" },
      marker,
    );
  }
});

Deno.test("createGuidedPromptTracker handles streaming chunks, submitting, invalid code retry, post-submit error, and buffer cap", () => {
  const tracker = createGuidedPromptTracker(recognizeCodePrompt, {
    startingTimeoutMs: 60_000,
  });
  try {
    assertEquals(tracker.state(), { kind: "starting" });
    const url = "https://auth.example.test/oauth/authorize?state=stream-1";
    tracker.push(enc(`Visit \x1b]8;;${url}\x07link\x1b]8;;\x07\r\n`));
    assertEquals(tracker.state(), { kind: "starting" });

    tracker.push(enc("Paste code here if prompted > "));
    assertEquals(tracker.state(), { kind: "ready", url, inputKind: "code" });

    tracker.markSubmitting(url, "code");
    assertEquals(tracker.state(), {
      kind: "submitting",
      url,
      inputKind: "code",
    });

    // Benign output during token exchange keeps submitting.
    tracker.push(enc("\r\nExchanging code...\r\n"));
    assertEquals(tracker.state(), {
      kind: "submitting",
      url,
      inputKind: "code",
    });

    // Invalid code feedback transitions back to ready with error.
    tracker.push(
      enc(
        "Invalid code. Please make sure the full code was copied.\r\nPaste code here if prompted > ",
      ),
    );
    assertEquals(tracker.state(), {
      kind: "ready",
      url,
      inputKind: "code",
      error: "Invalid code. Please make sure the full code was copied.",
    });

    // Submitting again and hitting a fatal error transitions to interactive.
    tracker.markSubmitting(url, "code");
    assertEquals(tracker.state(), {
      kind: "submitting",
      url,
      inputKind: "code",
    });
    tracker.push(enc("\r\nLogin failed: invalid_grant\r\n"));
    assertEquals(tracker.state(), { kind: "interactive" });
  } finally {
    tracker.dispose();
  }
});

Deno.test("createGuidedPromptTracker caps buffer to 32 KiB tail and reveals interactive on starting timeout", async () => {
  // Verify fallback timeout reveals terminal when still starting.
  const timed = createGuidedPromptTracker(recognizeCodePrompt, {
    startingTimeoutMs: 25,
  });
  try {
    assertEquals(timed.state(), { kind: "starting" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assertEquals(timed.state(), { kind: "interactive" });
  } finally {
    timed.dispose();
  }

  // Verify 32 KiB tail cap preserves recent recognized prompt even after noisy banner output.
  const capped = createGuidedPromptTracker(recognizeCodePrompt, {
    startingTimeoutMs: 60_000,
  });
  try {
    capped.push(enc("x".repeat(40 * 1024) + "\n"));
    const url = "https://auth.example.test/oauth/authorize?state=after-noise";
    capped.push(enc(`${url}\nPaste code here > `));
    assertEquals(capped.state(), { kind: "ready", url, inputKind: "code" });
  } finally {
    capped.dispose();
  }
});

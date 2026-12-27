import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

// A separate rule id keeps the sync-call baseline in eslint-suppressions.json apart from the Tools import restriction.
const noSyncCall = {
  meta: { type: "problem", schema: [], messages: { sync: "Do not block the request handler: use the async form (fs.promises, execFile), or record why the order needs a synchronous call." } },
  create: (context) => ({
    CallExpression(node) {
      const { callee } = node;
      const name = callee.type === "Identifier" ? callee.name
        : callee.type !== "MemberExpression" ? undefined
        : !callee.computed ? callee.property.name
        : callee.property.type === "Literal" ? callee.property.value : undefined;
      if (typeof name === "string" && name.endsWith("Sync")) context.report({ node, messageId: "sync" });
    },
  }),
};

const eslintConfig = [
  ...coreWebVitals,
  ...typescript,
  {
    // doc/history holds past work records (evidence scripts, report pages with third-party bundles), not maintained source.
    // Rune's generated web entry bundles the upstream compiler and platform glue.
    ignores: ["Tools/**", ".omp/**", ".runtime-patch-home/**", ".gitnexus/**", ".next-verify/**", "doc/history/**", "public/studio/studio.js"],
  },
  {
    // Ratchet: new violations fail lint; existing ones are recorded in eslint-suppressions.json.
    rules: {
      "react-hooks/immutability": "error",
      "react-hooks/refs": "error",
      "react-hooks/set-state-in-effect": "error",
    },
  },
  {
    // The harness tree is copied to ~/.omp/agent and runs apart from the app. App code takes shared
    // contracts from lib/harness-contracts (bin/sync-harness-contracts.mjs); tests may still load harness code.
    files: ["app/**", "components/**", "hooks/**", "lib/**"],
    ignores: ["**/*.test.*"],
    rules: {
      "no-restricted-imports": ["error", {
        // Case-sensitive: `@oh-my-pi/pi-coding-agent/tools/...` is a package path, not the Tools/ folder.
        patterns: [{ group: ["**/Tools/**"], caseSensitive: true, message: "Import shared harness contracts from lib/harness-contracts instead." }],
      }],
      // no-restricted-imports does not see import(…) or require(…) with a fixed path, quoted or in backticks.
      "no-restricted-syntax": ["error", ...["ImportExpression >", "CallExpression[callee.name='require'] >"].flatMap((parent) => [
        `${parent} Literal[value=/(^|\\/)Tools\\//]`,
        `${parent} TemplateLiteral[quasis.0.value.cooked=/(^|\\/)Tools\\//]`,
      ]).map((selector) => ({ selector, message: "Import shared harness contracts from lib/harness-contracts instead." }))],
    },
  },
  {
    // Ratchet for request handlers: a new blocking *Sync call fails lint. The existing ones are recorded in
    // eslint-suppressions.json; most are a read → modify → save sequence that must not interleave with another request.
    // Test files are not request handlers and stay out.
    files: ["app/api/**"],
    ignores: ["**/*.test.*"],
    plugins: { cuelo: { rules: { "no-sync-call": noSyncCall } } },
    rules: { "cuelo/no-sync-call": "error" },
  },
];

export default eslintConfig;

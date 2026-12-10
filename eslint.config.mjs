import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

const eslintConfig = [
  ...coreWebVitals,
  ...typescript,
  {
    // doc/history holds past work records (evidence scripts, report pages with third-party bundles), not maintained source.
    ignores: ["Tools/**", ".omp/**", ".runtime-patch-home/**", ".gitnexus/**", ".next-verify/**", "doc/history/**"],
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
];

export default eslintConfig;

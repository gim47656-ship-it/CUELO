import typescript from "eslint-config-next/typescript";

// `bun run lint:tools`: Tools/ runs under Bun apart from the app, so it takes the TypeScript rules without the
// React and Next ones. Errors that predate this check are recorded in eslint-suppressions.tools.json.
// Same scope as tsconfig.tools.json: the graders are task repositories copied into eval sandboxes.
const eslintToolsConfig = [
  ...typescript,
  { ignores: ["**/node_modules/**", "**/doc/**", "Tools/OMP_Global_Config/evals/outcome/graders/**"] },
];

export default eslintToolsConfig;

import js from "@eslint/js"
import nx from "@nx/eslint-plugin"
import prettier from "eslint-config-prettier"
import perfectionist from "eslint-plugin-perfectionist"
import tseslint from "typescript-eslint"

// Plugins may import only the contract packages (plugin-sdk, schema); never core internals.
const boundaries = [
  {
    sourceTag: "type:app",
    onlyDependOnLibsWithTags: ["type:package", "type:contract"],
  },
  {
    sourceTag: "type:package",
    onlyDependOnLibsWithTags: ["type:package", "type:contract"],
  },
  { sourceTag: "type:contract", onlyDependOnLibsWithTags: ["type:contract"] },
  { sourceTag: "type:plugin", onlyDependOnLibsWithTags: ["type:contract"] },
]

export default tseslint.config(
  {
    ignores: [
      "**/dist",
      "**/coverage",
      "**/node_modules",
      ".nx",
      ".agents",
      "packages/clickhouse/bench/out",
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ["**/*.ts", "**/*.tsx"],
    plugins: { "@nx": nx },
    rules: {
      "@nx/enforce-module-boundaries": [
        "error",
        { allow: [], depConstraints: boundaries },
      ],
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    plugins: { perfectionist },
    rules: {
      "perfectionist/sort-imports": [
        "error",
        {
          type: "natural",
          newlinesBetween: 1,
          groups: [
            "side-effect",
            ["type-builtin", "value-builtin"],
            ["type-external", "value-external"],
            ["type-internal", "value-internal"],
            ["type-parent", "type-sibling", "type-index"],
            ["value-parent", "value-sibling", "value-index"],
            "unknown",
          ],
          internalPattern: ["^@baliset/"],
        },
      ],
      "perfectionist/sort-named-imports": ["error", { type: "natural" }],
      "perfectionist/sort-exports": ["error", { type: "natural" }],
    },
  },
  prettier,
)

import js from "@eslint/js";
import jsdoc from "eslint-plugin-jsdoc";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

const VAGUE_NAMES = [
  "data",
  "info",
  "item",
  "result",
  "temp",
  "handle",
  "process",
  "manager",
  "helper",
  "util",
];

const noCommentsInBodies = {
  meta: {
    type: "problem",
    schema: [],
    messages: { body: "Comments are not allowed inside function bodies." },
  },
  create(context) {
    const bodies = [];
    return {
      "FunctionDeclaration, FunctionExpression, ArrowFunctionExpression"(node) {
        bodies.push(node.body.range);
      },
      "Program:exit"() {
        for (const comment of context.sourceCode.getAllComments()) {
          const [start] = comment.range;
          const directive = /^\s*eslint-disable[^]*\s--\s+\S/.test(comment.value);
          if (!directive && bodies.some(([from, to]) => start > from && start < to)) {
            context.report({ loc: comment.loc, messageId: "body" });
          }
        }
      },
    };
  },
};

const noLineComments = {
  meta: {
    type: "problem",
    schema: [],
    messages: { line: "Line comments are not allowed; use TSDoc or a described lint directive." },
  },
  create(context) {
    return {
      "Program:exit"() {
        for (const comment of context.sourceCode.getAllComments()) {
          const directive = /^\s*eslint-disable[^]*\s--\s+\S/.test(comment.value);
          if (comment.type === "Line" && !directive)
            context.report({ loc: comment.loc, messageId: "line" });
        }
      },
    };
  },
};

export default tseslint.config(
  { ignores: ["dist", "node_modules", "src/generated", "scripts", "eslint.config.js"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  jsdoc.configs["flat/recommended-typescript-error"],
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: {
      sonarjs,
      local: {
        rules: { "no-comments-in-bodies": noCommentsInBodies, "no-line-comments": noLineComments },
      },
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      "local/no-comments-in-bodies": "error",
      "local/no-line-comments": "error",
      "sonarjs/cognitive-complexity": ["error", 15],
      "max-depth": ["error", 3],
      "max-params": ["error", 4],
      "max-lines": ["error", { max: 500, skipBlankLines: false, skipComments: false }],
      "max-lines-per-function": ["error", { max: 100, skipBlankLines: false, skipComments: false }],
      "id-denylist": ["error", ...VAGUE_NAMES],
      "no-empty": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      "@typescript-eslint/prefer-promise-reject-errors": ["error", { allowThrowingUnknown: true }],
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "jsdoc/require-jsdoc": [
        "error",
        {
          publicOnly: true,
          require: { ClassDeclaration: true, FunctionDeclaration: true, MethodDefinition: true },
          contexts: ["TSInterfaceDeclaration", "TSTypeAliasDeclaration"],
        },
      ],
      "jsdoc/tag-lines": "off",
      "jsdoc/require-yields-type": "off",
      "jsdoc/require-param": "error",
      "jsdoc/require-returns": ["error", { checkGetters: false }],
      "jsdoc/require-throws": "error",
    },
  },
  {
    files: ["test/**/*.ts", "examples/**/*.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "off",
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      "@typescript-eslint/no-unnecessary-type-parameters": "off",
      "max-lines-per-function": "off",
      "jsdoc/require-jsdoc": "off",
      "jsdoc/require-param": "off",
      "jsdoc/require-returns": "off",
      "jsdoc/require-throws": "off",
    },
  },
);

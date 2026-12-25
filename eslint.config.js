// eslint.config.js
import globals from "globals";
import { defineConfig } from "eslint/config";
import pluginJs from "@eslint/js";
import json from "@eslint/json";
import markdown from "@eslint/markdown";
import noFloatingPromise from "eslint-plugin-no-floating-promise";

/** @type {import('eslint').Linter.Config[]} */
export default defineConfig([
  // First, import the recommended configuration
  {
    ...pluginJs.configs.recommended,
    files: ["**/*.{js,mjs,cjs}"],
  },

  {
    files: ["**/*.json"],
    plugins: { json },
    language: "json/json",
    extends: ["json/recommended"],
  },
  {
    files: ["**/*.md"],
    plugins: { markdown },
    language: "markdown/gfm",
    extends: ["markdown/recommended"],
  },

  // Then override or customize specific rules
  {
    files: ["**/*.{js,mjs,cjs}"],
    plugins: {
      "no-floating-promise": noFloatingPromise,
    },
    languageOptions: {
      globals: globals.browser,
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      "no-undef": "error",              // Disallow the use of undeclared variables or functions.
      "semi": ["error", "always"],      // Require the use of semicolons at the end of statements.
      "curly": "off",                   // Do not enforce the use of curly braces around blocks of code.
      "no-unused-vars": "off",          // Disable warnings for unused variables.
      "no-unreachable": "off",          // Disable warnings for unreachable code.
      "require-await": "error",         // Disallow async functions which have no await expression
      "no-floating-promise/no-floating-promise": "error", // Disallow Promises without error handling or awaiting
    },
  },
  {
    files: ["src/**/*.js", "tests/**/*.mjs", "tests/unit/**/*.js"],
    languageOptions: {
      globals: {
        ...Object.fromEntries(Object.keys(globals.browser).map(name => [name, "off"])),
        ...globals.node,
      },
    },
  },
]);

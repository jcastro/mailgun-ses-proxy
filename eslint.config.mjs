import js from "@eslint/js"
import next from "@next/eslint-plugin-next"
import parser from "@typescript-eslint/parser"
import hooks from "eslint-plugin-react-hooks"
import globals from "globals"

export default [
    { ignores: [".next/**", "dist/**", "lib/generated/**", "coverage/**", "next-env.d.ts"] },
    {
        files: ["**/*.{mjs,js}"],
        languageOptions: { globals: { ...globals.node, Bun: "readonly" } },
        rules: js.configs.recommended.rules,
    },
    {
        files: ["**/*.{ts,tsx}"],
        languageOptions: { parser },
        rules: {
            "no-async-promise-executor": "error",
            "no-cond-assign": "error",
            "no-constant-binary-expression": "error",
            "no-dupe-else-if": "error",
            "no-duplicate-case": "error",
            "no-fallthrough": "error",
            "no-promise-executor-return": "error",
            "no-self-assign": "error",
            "no-unreachable": "error",
            "no-unsafe-finally": "error",
            "no-unsafe-optional-chaining": "error",
            "use-isnan": "error",
        },
    },
    {
        files: ["**/*.tsx"],
        plugins: { "@next/next": next, "react-hooks": hooks },
        rules: {
            ...next.configs["core-web-vitals"].rules,
            "react-hooks/rules-of-hooks": "error",
            "react-hooks/exhaustive-deps": "error",
        },
    },
]

/**
 * Local browser harness for Razorpay: `npm run harness:razorpay`. Serves the
 * real RazorpayCard and the real Payments page; only the server functions
 * (fake-functions.ts), the router and react-start are swapped. Nothing talks
 * to Supabase or Razorpay. Not part of the app build.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here("."),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      {
        find: /^@\/lib\/(razorpay|payments|payment-links)\.functions$/,
        replacement: here("./fake-functions.ts"),
      },
      { find: /^@tanstack\/react-router$/, replacement: here("./router-stub.ts") },
      { find: /^@tanstack\/react-start$/, replacement: here("../calls/react-start-stub.ts") },
      { find: /^@\//, replacement: `${here("../../src")}/` },
    ],
  },
  server: { port: 5198, strictPort: true, host: "127.0.0.1" },
});

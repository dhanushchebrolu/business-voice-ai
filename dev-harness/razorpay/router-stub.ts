/** Harness only: a file route is just its options, so main.tsx can render the page component. */
export const createFileRoute = () => (options: Record<string, unknown>) => ({ options });

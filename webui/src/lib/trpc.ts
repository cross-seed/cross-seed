import {
  createTRPCClient,
  httpBatchLink,
  httpLink,
  httpSubscriptionLink,
  splitLink,
} from "@trpc/client";
import { createTRPCContext } from "@trpc/tanstack-react-query";
import type { AppRouter } from "@cross-seed/api-types";

const url = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/trpc`;

// Create a tRPC client (for usage outside of React)
export const trpcClient = createTRPCClient<AppRouter>({
  links: [
    splitLink({
      condition: (op) => op.type === "subscription",
      true: httpSubscriptionLink({ url }),
      false: splitLink({
        // Service probes can take seconds. Never hold up recovery or navigation.
        condition: (op) => op.path === "health.get",
        true: httpLink({ url }),
        false: httpBatchLink({ url }),
      }),
    }),
  ],
});

// Create the tRPC context for React hooks
export const { TRPCProvider, useTRPC } = createTRPCContext<AppRouter>();

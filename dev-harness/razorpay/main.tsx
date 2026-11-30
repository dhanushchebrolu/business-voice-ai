/**
 * Local browser harness for the Razorpay integration UI (fake data, see
 * fake-functions.ts): the real RazorpayCard as Integrations renders it, and
 * the real Payments page. The bar toggles the simulated deployment-level
 * live-links switch. Not part of the app build.
 */
import { StrictMode, useState, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import "@/styles.css";
import { Toaster } from "@/components/ui/sonner";
import { toast } from "sonner";
import { RazorpayCard } from "@/components/integrations/RazorpayCard";
import { Route as PaymentsRoute } from "@/routes/app.payments";
import {
  listRazorpayConnections,
  verifyRazorpayConnection,
  disconnectRazorpayConnection,
  setLiveLinksEnabled,
} from "./fake-functions";

const BUSINESS_ID = "11111111-1111-4111-8111-111111111111";
const PaymentsPage = (PaymentsRoute as unknown as { options: { component: ComponentType } }).options
  .component;

function Harness() {
  const qc = useQueryClient();
  const [live, setLive] = useState(false);
  const { data: connections } = useQuery({
    queryKey: ["razorpay-connections"],
    queryFn: () => listRazorpayConnections(),
  });
  const refresh = () => qc.invalidateQueries();

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <div className="flex items-center gap-2 rounded border border-border p-2 text-xs">
        <span className="font-medium">Simulated deployment:</span>
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={live}
            onChange={(e) => {
              setLive(e.target.checked);
              setLiveLinksEnabled(e.target.checked);
              void refresh();
            }}
          />
          RAZORPAY_LIVE_PAYMENT_LINKS_ENABLED
        </label>
      </div>
      <div className="max-w-xl">
        <RazorpayCard
          businessId={BUSINESS_ID}
          businessName="Smile Dental (fake)"
          oauthModes={{ test: true, live: true }}
          connections={(connections ?? []) as never}
          connectingOAuth={false}
          onConnectOAuth={(mode, confirmLive) =>
            toast.info(`Harness: would start ${mode} OAuth (confirmLive=${confirmLive})`)
          }
          verifyingId={null}
          onVerify={() => void verifyRazorpayConnection().then(refresh)}
          reconnectingId={null}
          onReconnectOAuth={() => undefined}
          disconnectingId={null}
          onDisconnect={(connectionId) =>
            void disconnectRazorpayConnection({ data: { connectionId } }).then(refresh)
          }
        />
      </div>
      <PaymentsPage />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <Harness />
      <Toaster />
    </QueryClientProvider>
  </StrictMode>,
);

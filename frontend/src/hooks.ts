import { useQuery } from "@tanstack/react-query";

import { api, type Alert, type Contact, type LatestResponse, type Reading } from "@/src/api";
import { useAuth } from "@/src/auth";

export function useLatest() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["latest"],
    queryFn: () => api<LatestResponse>("/readings/latest"),
    enabled: !!user,
    refetchInterval: 3000,
  });
}

export function useReadings(
  range: string,
  source: "device" | "demo",
  flagged: boolean,
  poll = false,
) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["readings", range, source, flagged],
    queryFn: () =>
      api<Reading[]>(
        `/readings?range=${encodeURIComponent(range)}&source=${source}&flagged=${flagged}`,
      ),
    enabled: !!user,
    refetchInterval: poll ? 3000 : false,
  });
}

export function useAlerts() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["alerts"],
    queryFn: () => api<Alert[]>("/alerts"),
    enabled: !!user,
    refetchInterval: 5000,
  });
}

export function useContacts() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["contacts"],
    queryFn: () => api<Contact[]>("/contacts"),
    enabled: !!user,
  });
}

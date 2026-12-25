import { request } from "./client";
import type {
  Badge,
  CampaignProgress,
  PersonnelRecords,
} from "../play/identity";
export const getProgress = (url?: string, signal?: AbortSignal) =>
  request<{ progress: CampaignProgress[] }>(url, "/api/progress", { signal });
export const getBadges = (url?: string, signal?: AbortSignal) =>
  request<{ badges: Badge[]; records: PersonnelRecords | null }>(
    url,
    "/api/badges",
    { signal },
  );
/** Removes every run and saved game of one story for the signed-in player. */
export const deleteStoryProgress = (
  url: string | undefined,
  campaignId: string,
) =>
  request<{ ok: true }>(
    url,
    `/api/campaigns/${encodeURIComponent(campaignId)}/progress`,
    { method: "DELETE" },
  );

import { screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "../test/render";
import OfflinePage from "./OfflinePage";
import { LOCALE_STORAGE_KEY } from "../app/locale/locale";
import { clearSidecarCache } from "../play/localize";
import portable from "../../public/campaigns/bulgaria-bureaucracy.json";
import sidecar from "../../public/translations/bulgaria-bureaucracy.bg.json";

const download = { key: "d", bundle: { portable, assets: [] } };

vi.mock("./database", () => ({
  records: async (store: string) => (store === "downloads" ? [download] : []),
  removeRecord: async () => {},
}));

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  clearSidecarCache();
});

it("names a stored download in the shell's language", async () => {
  localStorage.setItem(LOCALE_STORAGE_KEY, "bg");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(sidecar)),
  );
  render(<OfflinePage />);
  expect(
    await screen.findByRole("heading", {
      name: sidecar.entries["$catalog.title"].text,
    }),
  ).toBeVisible();
  expect(
    screen.queryByRole("heading", { name: portable.catalog.title }),
  ).toBeNull();
});

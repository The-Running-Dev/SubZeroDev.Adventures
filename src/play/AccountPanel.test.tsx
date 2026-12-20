import { render } from "../test/render";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AccountPanel } from "./AccountPanel";
import type { Identity } from "./identity";

const identity: Identity = {
  playerId: "player-1",
  kind: "member",
  displayName: "Admin player",
  signInProvider: "oidc",
};

function renderPanel(isAdmin: boolean, pendingInvites?: number): void {
  render(
    <AccountPanel
      apiUrl="https://api.example.test"
      identity={identity}
      loading={false}
      authError={null}
      onChanged={() => {}}
      isAdmin={isAdmin}
      pendingInvites={pendingInvites}
      profileAvailable
    />,
  );
}

describe("AccountPanel admin link", () => {
  it("shows Admin beside the account control for an authorized session", async () => {
    renderPanel(true);

    expect(await screen.findByRole("link", { name: "Admin" })).toHaveAttribute(
      "href",
      "/?admin",
    );
  });

  it("badges the Admin link with the invite requests waiting, and names the count for a screen reader", async () => {
    renderPanel(true, 3);

    const link = await screen.findByRole("link", {
      name: "Admin, 3 invite requests waiting",
    });
    expect(link).toHaveTextContent("3");
    expect(link).toHaveAttribute("href", "/?admin");
  });

  it("shows no badge with nothing waiting", async () => {
    renderPanel(true, 0);

    expect(
      await screen.findByRole("link", { name: "Admin" }),
    ).toHaveTextContent(/^Admin$/);
  });

  it("hides Admin for a non-admin session", async () => {
    renderPanel(false);

    expect(
      screen.queryByRole("link", { name: "Admin" }),
    ).not.toBeInTheDocument();
  });
});

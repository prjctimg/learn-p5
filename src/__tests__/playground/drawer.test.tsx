import React from "react";
import { describe, expect, it, jest } from "@jest/globals";
import DrawerContent from "../../components/DrawerContent";
import { renderWithProviders } from "../../test/renderWithProviders";

jest.mock("expo-router", () => ({
  usePathname: () => "/dashboard",
  useRouter: () => ({ push: jest.fn() }),
}));

describe("DrawerContent", () => {
  it("includes Playground nav item", async () => {
    const { findByLabelText } = await renderWithProviders(
      <DrawerContent onClose={() => {}} />
    );
    expect(await findByLabelText("Playground")).toBeTruthy();
  });
});

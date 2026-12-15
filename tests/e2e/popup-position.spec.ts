import { expect, test } from "@playwright/test";

for (const position of ["fixed", "absolute"] as const) {
  test(`${position} popup can measure and re-open with reduced motion`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setContent(`<button>Open</button><div role="listbox">Option</div>`);
    await page.addStyleTag({ path: "app/globals.css" });
    const popup = page.getByRole("listbox");
    const measurements = await popup.evaluate((element, mode) => {
      element.style.position = mode;
      const anchor = document.querySelector("button")!.getBoundingClientRect();
      const results = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        element.style.left = "-1000vw";
        element.style.top = "-1000vh";
        element.getBoundingClientRect();

        // Floating controls reset their offsets and measure in the same frame.
        element.style.left = "0px";
        element.style.top = "0px";
        const origin = element.getBoundingClientRect();
        element.style.left = `${anchor.left - origin.left}px`;
        element.style.top = `${anchor.bottom - origin.top}px`;
        const placed = element.getBoundingClientRect();
        results.push([placed.left - anchor.left, placed.top - anchor.bottom]);
      }
      return results;
    }, position);
    expect(measurements).toEqual([[0, 0], [0, 0]]);
    await expect(popup).toBeInViewport();
  });
}

test("reduced motion also cancels explicit transition delays", async ({ page }) => {
  await page.setContent('<div role="listbox" style="transition: left 1s 2s">Option</div>');
  await page.addStyleTag({ path: "app/globals.css" });
  const popup = page.getByRole("listbox");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(popup).toHaveCSS("transition-duration", "0s");
  await expect(popup).toHaveCSS("transition-delay", "0s");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(popup).toHaveCSS("transition-duration", "1s");
  await expect(popup).toHaveCSS("transition-delay", "2s");
});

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

for (const theme of ["light", "dark"] as const) {
  test(`component text keeps its own contrast in the ${theme} theme`, async ({ page }) => {
    await page.setContent(`
      <html data-theme="${theme}">
        <body>
          <p id="plain">Body text</p>
          <div role="tooltip"><span>Series <b>42%</b></span></div>
          <button><span>Save</span></button>
          <section><div><p>Status</p></div></section>
        </body>
      </html>
    `);
    await page.addStyleTag({ content: `
      [role="tooltip"], button { background: #182945; color: white; }
      section { color: #146c43; background: white; }
    ` });
    await page.addStyleTag({ path: "app/globals.css" });
    const white = "rgb(255, 255, 255)";
    await expect(page.getByRole("tooltip").locator("span")).toHaveCSS("color", white);
    await expect(page.getByRole("button").locator("span")).toHaveCSS("color", white);
    await expect(page.locator("section p")).toHaveCSS("color", "rgb(20, 108, 67)");
    await expect(page.locator("#plain")).toHaveCSS(
      "color", theme === "dark" ? "rgb(228, 228, 231)" : "rgb(15, 15, 15)",
    );
  });
}

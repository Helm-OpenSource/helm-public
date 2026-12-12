import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/imports/template/[type]/route";
import { getImportConfig, previewCsvImport } from "@/lib/imports";

const types = ["contacts", "opportunities", "meetings"] as const;

function download(type: string, accept: string) {
  return GET(new Request(`https://fixture.example/api/imports/template/${type}`, {
    headers: { accept },
  }), { params: Promise.resolve({ type }) });
}

describe("import template download", () => {
  it.each(types)("serves the same %s template to the website and CLI", async (type) => {
    const browser = await download(type, "text/html,application/xhtml+xml,*/*;q=0.8");
    const cli = await download(type, "text/csv");
    const config = getImportConfig(type);

    for (const response of [browser, cli]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(response.headers.get("content-disposition")).toBe(`attachment; filename="helm-${type}-template.csv"`);
    }

    const cliBytes = Buffer.from(await cli.arrayBuffer());
    expect(cliBytes).toEqual(Buffer.from(await browser.arrayBuffer()));
    expect(cliBytes).toEqual(Buffer.from(config.template, "utf8"));

    const preview = previewCsvImport({ type, csvText: cliBytes.toString("utf8") });
    expect(preview.totalRows).toBe(2);
    expect(preview.validation).toEqual([]);
    for (const field of config.fields.filter(({ required }) => required)) {
      expect(preview.mapping[field.key]).toBe(field.label);
    }
  });

  it.each(["companies", "Contacts", "__proto__"])("rejects %s without a CSV attachment", async (type) => {
    const response = await download(type, "text/csv");
    expect(response.status).toBe(400);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.text()).toBe("unsupported import type");
  });
});

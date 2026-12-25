import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  apiFetch,
  AUTH_TOKEN_STORAGE_KEY,
  ingestStatement,
  setStoredToken,
} from "../api";

describe("api.ts HTTP client", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("injects Authorization Bearer header when token is stored", async () => {
    setStoredToken("jwt-test-token");
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await apiFetch<{ ok: boolean }>("/api/me");
    expect(result.ok).toBe(true);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/me");
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer jwt-test-token");
  });

  it("parses canonical ApiErrorEnvelope into ApiError", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "VALIDATION_ERROR",
            message: "Nominal tidak valid",
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );

    await expect(apiFetch("/api/transactions")).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Nominal tidak valid",
    } satisfies Partial<ApiError>);
  });

  it("handles 204 No Content without JSON parse failure", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = await apiFetch<void>("/api/accounts/acc-1", {
      method: "DELETE",
    });
    expect(result).toBeUndefined();
  });

  it("sends multipart FormData for ingestStatement and never stores password", async () => {
    setStoredToken("jwt-import-token");
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          format: "bca_pdf",
          committed: false,
          summary: {
            total: 1,
            baru: 1,
            duplikat: 0,
            transfer_terdeteksi: 0,
            perlu_review: 0,
          },
          rows: [],
          account_balance: "100000.00",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const file = new File(["dummy"], "estatement.pdf", {
      type: "application/pdf",
    });
    await ingestStatement({
      file,
      accountId: "acc-bca",
      password: "super-secret-pdf-password",
      commit: false,
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(init?.body).toBeInstanceOf(FormData);
    const form = init?.body as FormData;
    expect(form.get("account_id")).toBe("acc-bca");
    expect(form.get("commit")).toBe("false");
    expect(form.get("password")).toBe("super-secret-pdf-password");
    expect(window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBe(
      "jwt-import-token",
    );
    expect(JSON.stringify(window.localStorage)).not.toContain(
      "super-secret-pdf-password",
    );
  });

  it("omits password field from FormData when blank", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          format: "bca_csv",
          committed: false,
          summary: {
            total: 0,
            baru: 0,
            duplikat: 0,
            transfer_terdeteksi: 0,
            perlu_review: 0,
          },
          rows: [],
          account_balance: "0.00",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const file = new File(["csv"], "stmt.csv", { type: "text/csv" });
    await ingestStatement({
      file,
      accountId: "acc-bca",
      password: "",
      commit: true,
    });

    const form = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(form.get("commit")).toBe("true");
    expect(form.has("password")).toBe(false);
  });
});

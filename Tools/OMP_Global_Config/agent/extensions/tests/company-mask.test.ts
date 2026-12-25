import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { COMPANY_MODE_FILE, companyMode, companyModeOn, maskPayload, maskText, maskTitleBlock, unmaskText } from "../lib/company-mask";

const before = getAgentDir();
const dir = mkdtempSync(join(tmpdir(), "company-mask-"));
let clock = 1_800_000_000;
function save(settings: object) {
  writeFileSync(join(dir, COMPANY_MODE_FILE), JSON.stringify({ salt: "test", ...settings }));
  clock += 1;
  utimesSync(join(dir, COMPANY_MODE_FILE), clock, clock);
  return companyModeOn();
}
beforeAll(() => { setAgentDir(dir); save({ enabled: true, words: ["가온정밀", "GAON", "GAON PRECISION", "한빛"] }); });
afterAll(() => { setAgentDir(before); rmSync(dir, { recursive: true, force: true }); });

const vendorToken = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");

describe("hidden", () => {
  const cases: [string, string, string][] = [
    ["SQL connection string", `Dim cn = "Server=192.168.0.10,1433;Database=MES_DB;User ID=sa;Password=Ab#12;"`, "Ab#12"],
    ["Pwd key", `connStr = "Data Source=10.0.0.5;Initial Catalog=QC;uid=app;Pwd=q1w2"`, "q1w2"],
    ["split VB literal", `"Server=db1;" & _\n    "Password=zx81;"`, "zx81"],
    ["JSON-escaped connection string", String.raw`{"db":"Server=a;Password=qq11\"}`, "qq11"],
    ["VB.NET", `Private dbPassword As String = "1234"`, "1234"],
    ["C#", `private const string ApiKey = "k9f8e7d6c5b4a321";`, "k9f8e7d6c5b4a321"],
    ["C# verbatim", `string pwd = @"pa55";`, "pa55"],
    ["App.config", `<add key="DbPassword" value="hunter2" />`, "hunter2"],
    ["App.config connection", `<add name="Main" connectionString="Server=x;User Id=u;Password=xmlpw9" />`, "xmlpw9"],
    ["XML element", `<Password>s3cret</Password>`, "s3cret"],
    ["XML setting", `<setting name="SmtpPassword" serializeAs="String">\n<value>smtp77</value>`, "smtp77"],
    ["env line", `DB_PASSWORD=admin`, "admin"],
    ["numbered line of a read", `12:DB_PASSWORD=letmein`, "letmein"],
    ["SQL login", `CREATE LOGIN app WITH PASSWORD = N'Login!1'`, "Login!1"],
    ["sqlcmd", `sqlcmd -S 192.168.0.10 -U sa -P Cmd!77 -Q "select 1"`, "Cmd!77"],
    ["URL", `postgres://app:urlpw@db:5432/x`, "urlpw"],
    ["NetworkCredential", `New NetworkCredential("user", "net!9")`, "net!9"],
    ["vendor token", `token ${vendorToken}`, vendorToken],
    ["private key", `-----BEGIN ${"PRIVATE"} KEY-----\n${"QUJD".repeat(16)}\n-----END ${"PRIVATE"} KEY-----`, "QUJDQUJD"],
    ["mobile", "연락처 010-1234-5678 입니다", "010-1234-5678"],
    ["landline", "TEL: 031) 123-4567", "123-4567"],
    ["email", `문의: hong.gd${"@"}gaon-mail.co.kr`, "hong.gd@"],
    ["resident number", "주민번호 900101-1234567", "900101-1234567"],
    ["business number", "사업자등록번호: 123-45-67890", "123-45-67890"],
    ["labelled person", "담당자: 홍길동 대리", "홍길동"],
    ["registered name", "가온정밀에서 요청", "가온정밀"],
    ["registered name with a prefix", "(주)가온정밀, 주식회사가온정밀", "가온정밀"],
    ["registered name after an escaped line break", String.raw`"납품처\n가온정밀 1공장"`, "가온정밀"],
    ["registered Latin name", "GAON 납품용, by GAON PRECISION", "GAON"],
    ["names joined by a slash", "가온정밀/한빛 비교", "한빛"],
    ["a name after a word SQL also uses", "parts from GAON arrived", "GAON"],
    ["a name in front of a statement", "GAON requested this query: SELECT id FROM Orders", "GAON"],
    ["a name behind a statement", "Run SELECT id FROM Orders for GAON", "GAON"],
    ["a name in a byline", "© 2026 BY GAON", "GAON"],
    ["password between plus signs", `Dim dbPassword As String = "+BlueMoon42+"`, "BlueMoon42"],
    ["password that contains a label word", `Dim dbPassword As String = "가상암호!"`, "가상암호"],
    ["quoted password that starts with a semicolon", `Dim cs = "Server=db;Pwd="";Blue42!"";Database=Plant"`, "Blue42"],
    ["password in words", `Dim Password As String = "blue river meadow"`, "river"],
    ["password in Korean words", `<add key="DbPassword" value="푸른하늘"/>`, "푸른하늘"],
    ["password with spaces", `Dim dbPassword As String = "Blue Moon 7788!"`, "Blue Moon"],
    ["password in Korean", `<Password>가상암호7788!</Password>`, "가상암호"],
    ["quoted in a connection string", `Server=db;User Id=sa;Password="Blue Moon; 7799!";Database=Plant;`, "Moon"],
    ["quoted in a VB literal", `cn = "Server=db;Password=""Red Moon 1"";Database=Plant"`, "Moon"],
  ];
  test.each(cases)("%s", (_name, text, secret) => {
    const masked = maskText(text);
    expect(masked).not.toContain(secret);
    expect(unmaskText(masked)).toEqual({ text, unknown: [] });
    expect(maskText(masked)).toBe(masked);
  });
  test("a distinctive credential is hidden wherever it turns up later", () => {
    maskText(`password = "Zebra#2041"`);
    expect(maskText("로그인 실패: Zebra#2041")).not.toContain("Zebra#2041");
  });
  test("title-block names of a document", () => {
    const text = maskTitleBlock("설계 홍길동 검토 김철수\n재질 SUS304 검토 요청");
    expect(text).not.toMatch(/홍길동|김철수/);
    expect(text).toContain("재질 SUS304 검토 요청");
  });
});

describe("kept", () => {
  test.each([
    `Public Class GaonMotor : Inherits GAON_Base`, `namespace Gaon.Vision.Core;`, `using Gaon;`, `Imports GAON.IO`,
    `SELECT GAON_ID, PASSWORD_HASH FROM GAON_DB.dbo.T_USER WHERE PWD_YN = 'Y'`, String.raw`D:\도면\가온정밀\베이스.dwg`, `src/gaon/main.vb`,
    `/home/user/가온정밀/data.csv`, `한빛나는 대한민국`, `GAON-X200 센서`, `Server=192.168.0.10,1433;Database=GAON;Integrated Security=True`,
    `password = txtPassword.Text`, `string password = GetPassword();`, `passwordLabel = "비밀번호를 입력하세요"`, `<input type="password" name="password">`,
    `tokenType: "bearer"`, `password: string;`, `const token = tokens[i];`, `PWD=/home/user/src`, `Password={0};User=x`,
    `D0100 M100 W0A0 X1F, 192.168.0.10:5007`, `Ø12.5 ±0.02 45° 031.5-0.05 R3 SUS304`, `barcode 8801234567891`, `ts 1766650000000`,
    `@@ -12,6 +12,8 @@ Public Sub Run()`, `icon${"@"}2x.png getty${"@"}tty1.service git@github.com:a/b.git`, `담당자: 미정`, `설계 변경 검토 요청`,
    `SELECT Gaon FROM Gaon WHERE id = 1;`, `SELECT *\nFROM GAON\nWHERE x = 1`, `SELECT a, GAON FROM T1 g JOIN GAON x ON x.a = g.a`, `UPDATE GAON SET a = 1`,
    `SELECT * FROM GAON AS customer WHERE customer.id = 1`, `SELECT * FROM GAON customer WHERE customer.id = 1`, `12:FROM GAON`, `SELECT a FROM T GROUP BY GAON`,
    `string password="", host="192.168.0.31", database="";`, `cn = "Server=db;Password='" & txtPw.Text & "';Database=Plant"`,
    `cn = "Server=db;Password=" + pw.Trim() + ";Database=Plant"`, `cn = "Server=db;Password="+pw+";Database=Plant"`,
  ])("%s", (text) => { expect(maskText(text)).toBe(text); });
});

test("a payload is copied only where it changes, and opaque fields stay", () => {
  const plain = { model: "GAON", messages: [{ role: "user", content: "hello" }] };
  expect(maskPayload(plain)).toBe(plain);
  const payload = {
    system: [{ type: "text", text: "고객 가온정밀" }],
    tools: [{ name: "x", input_schema: { description: "가온정밀" } }],
    messages: [
      plain.messages[0],
      { role: "assistant", content: [{ type: "thinking", thinking: "가온정밀", signature: "s" }, { type: "tool_use", id: "1", name: "x", input: { name: "가온정밀" } }] },
      { role: "assistant", tool_calls: [{ function: { name: "x", arguments: JSON.stringify({ text: `password = "1234"` }) } }] },
    ],
  };
  const copy = structuredClone(payload);
  const masked = maskPayload(payload);
  expect(payload).toEqual(copy);
  expect(masked.messages[0]).toBe(plain.messages[0]!);
  expect(masked.tools).toBe(payload.tools);
  const assistant = masked.messages[1] as unknown as { content: [{ thinking: string }, { input: { name: string } }] };
  expect(assistant.content[0]).toBe((payload.messages[1] as { content: unknown[] }).content[0] as never);
  expect(assistant.content[1].input.name).toStartWith("[[COMPANY-");
  const call = masked.messages[2] as { tool_calls: { function: { arguments: string } }[] };
  expect(JSON.parse(call.tool_calls[0]!.function.arguments).text).toMatch(/^password = "\[\[PASSWORD-/);
});

test("a payload hides what has no text around it", () => {
  const call = { function: { arguments: JSON.stringify({ password: "Cedar!7788" }) } };
  expect(JSON.stringify(maskPayload({ calls: [call], input: { dbPwd: "Maple!77" }, content: "한빛" }))).not.toMatch(/Cedar|Maple|한빛/);
  const long = JSON.stringify({ padding: "a".repeat(4200), phone: "010-9876-5432" });
  expect(maskPayload({ content: long }).content).not.toContain("010-9876-5432");
  const image = "QUJD".repeat(2000);
  expect(maskPayload({ content: image }).content).toBe(image);
});

test("restoring a text does not clear what else it says", () => {
  const { text } = unmaskText(`${maskText("010-1111-2222")} / 010-3333-4444`);
  expect(text).toBe("010-1111-2222 / 010-3333-4444");
  expect(maskText(text)).not.toMatch(/010-/);
});

test("a .NET public key token is an identifier, in arguments too", () => {
  const args = { publicKeyToken: "b77a5c561934e089" };
  expect(maskPayload({ args })).toEqual({ args });
});

test("a password field is hidden whatever stands before its name", () => {
  expect(JSON.stringify(maskPayload({ args: { publicKeyPassword: "BlueMoon43!" } }))).not.toContain("BlueMoon43!");
});

type Handler = (event: Record<string, unknown>) => unknown;
function handlers() {
  const map = new Map<string, Handler>();
  companyMode({ on: (name: string, handler: Handler) => map.set(name, handler) } as never);
  return map;
}

test("a tool gets the real values, the replay reads as the model wrote it", () => {
  const written = maskText(`dbPassword = "Real#77"`).replace("dbPassword", "newPassword");
  const result = handlers().get("tool_call")!({ toolName: "edit", input: { input: written, path: "a.vb" } }) as { input: Record<string, string> };
  expect(result.input).toEqual({ input: `newPassword = "Real#77"` });
  expect(maskText(result.input.input!)).toBe(written);
  expect(handlers().get("tool_call")!({ toolName: "web_search", input: { query: maskText("가온정밀 주가") } })).toBeUndefined();
  for (const toolName of ["write", "task", "web_search"]) {
    expect(handlers().get("tool_call")!({ toolName, input: { content: "[[PASSWORD-ABCDE]]" } })).toMatchObject({ block: true });
  }
});

test("off: requests pass untouched, and text that looks like a placeholder is ordinary where it was never on", () => {
  save({ enabled: false, words: ["가온정밀"] });
  expect(handlers().get("before_provider_request")!({ payload: { messages: ["가온정밀"] } })).toBeUndefined();
  save({ enabled: false, salt: "" });
  expect(handlers().get("tool_call")!({ toolName: "write", input: { content: "[[PASSWORD-ABCDE]]" } })).toBeUndefined();
  save({ enabled: true, words: ["가온정밀"] });
});

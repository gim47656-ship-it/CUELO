/**
 * Codex closes a translation where the next speech begins, even inside a word, and sends its remaining words as
 * the opening of the next turn: "…영화관에 일", then "곱 시 표가 있어요. 우리 아직…". In 92 recorded translations the
 * remaining words came 101 to 224 ms after such a cut, while newly heard speech was never translated within 640 ms.
 */
const REST_MS = 500;
const CLOSED = /[.!?。？！…]["'”’)]*$/;
/** A dot behind a digit may still become a decimal number. */
const SENTENCE_END = /(?:[!?。？！…]|\.(?=\s)|(?<!\d)\.$)+["'”’)]*/;

/** The captions of an interpreter's translations, each whole sentence with the speech it belongs to. */
export class TranslationCaptions {
  /** A translation that ended without a full stop. While `timer` runs, nothing has followed it yet. */
  private cut: { text: string; joint: string; timer: ReturnType<typeof setTimeout> | undefined } | undefined;
  /** How many characters of the current turn were shown with the one before; its final may be spaced differently. */
  private shown = 0;
  /** The caption on screen that has no final yet. */
  private open = "";

  constructor(private readonly emit: (text: string, final: boolean) => void) {}

  /** `text` is the turn so far and `sent` its newest part as it came. */
  added(sent: string, text: string): void {
    this.follow(sent);
    this.show(text, false, false);
  }

  /** `spaced` when the turn's last part ended with a space, which `text` no longer has. */
  done(sent: string, text: string, spaced: boolean): void {
    this.follow(sent);
    this.show(text, true, spaced);
    this.shown = 0;
  }

  /** Nothing more is coming for the caption on screen. */
  flush(): void {
    clearTimeout(this.cut?.timer);
    this.cut = undefined;
    this.shown = 0;
    if (this.open) this.send(this.open, true);
  }

  /** Something came while a cut translation waited: these are its remaining words. */
  private follow(sent: string): void {
    if (!this.cut?.timer) return;
    clearTimeout(this.cut.timer);
    this.cut.timer = undefined;
    if (/^\s/.test(sent)) this.cut.joint = " ";
  }

  private show(text: string, done: boolean, spaced: boolean): void {
    let own = after(text, this.shown);
    if (this.cut) {
      const end = SENTENCE_END.exec(text);
      const rest = end ? text.slice(0, end.index + end[0].length) : text;
      const whole = this.cut.text + this.cut.joint + rest;
      if (!end && !done) {
        this.send(whole, false);
        return;
      }
      this.cut = undefined;
      if (end) {
        this.send(whole, true);
        this.shown = rest.replace(/\s/g, "").length;
        own = after(text, this.shown);
      } else own = whole;
    }
    if (!own) return;
    if (!done || CLOSED.test(own)) {
      this.send(own, done);
      return;
    }
    this.open = own;
    this.cut = { text: own, joint: spaced ? " " : "", timer: setTimeout(() => this.flush(), REST_MS) };
  }

  private send(text: string, final: boolean): void {
    this.open = final ? "" : text;
    this.emit(text, final);
  }
}

/** `text` without its first `count` characters, spaces not counted. */
function after(text: string, count: number): string {
  let at = 0;
  for (let left = count; left > 0 && at < text.length; at += 1) if (/\S/.test(text.charAt(at))) left -= 1;
  return text.slice(at).trimStart();
}

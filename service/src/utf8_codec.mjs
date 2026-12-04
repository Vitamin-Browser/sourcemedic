/** UTF-8 web codecs constructed inside the parity VM; no host objects cross realms. */
export function createUtf8Classes() {
  const bytesFor = (point) => point < 0x80 ? [point]
    : point < 0x800 ? [0xc0 | point >> 6, 0x80 | point & 63]
      : point < 0x10000 ? [0xe0 | point >> 12, 0x80 | point >> 6 & 63, 0x80 | point & 63]
        : [0xf0 | point >> 18, 0x80 | point >> 12 & 63, 0x80 | point >> 6 & 63, 0x80 | point & 63];
  class TextEncoder {
    get encoding() { return 'utf-8'; }
    encode(input = '') {
      const result = [];
      for (const char of String(input)) {
        let point = char.codePointAt(0);
        if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
        result.push(...bytesFor(point));
      }
      return new Uint8Array(result);
    }
    encodeInto(input, destination) {
      if (!ArrayBuffer.isView(destination) || Object.prototype.toString.call(destination) !== '[object Uint8Array]')
        throw new TypeError('Expected Uint8Array destination');
      let read = 0, written = 0;
      for (const char of String(input)) {
        let point = char.codePointAt(0);
        if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
        const bytes = bytesFor(point);
        if (written + bytes.length > destination.length) break;
        destination.set(bytes, written);
        written += bytes.length;
        read += char.length;
      }
      return { read, written };
    }
  }
  class TextDecoder {
    #needed = 0; #seen = 0; #point = 0; #lower = 0x80; #upper = 0xbf;
    #stream = false; #bomSeen = false; #fatal; #ignoreBOM;
    constructor(label = 'utf-8', options = {}) {
      if (!['utf-8', 'utf8', 'unicode-1-1-utf-8'].includes(String(label).trim().toLowerCase()))
        throw new RangeError('Parity environment supports UTF-8 decoding only');
      this.#fatal = Boolean(options.fatal);
      this.#ignoreBOM = Boolean(options.ignoreBOM);
    }
    get encoding() { return 'utf-8'; }
    get fatal() { return this.#fatal; }
    get ignoreBOM() { return this.#ignoreBOM; }
    #reset() { this.#needed = this.#seen = this.#point = 0; this.#lower = 0x80; this.#upper = 0xbf; }
    decode(input = undefined, options = {}) {
      let bytes;
      if (input === undefined) bytes = new Uint8Array(0);
      else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      else if (['[object ArrayBuffer]', '[object SharedArrayBuffer]'].includes(Object.prototype.toString.call(input))) bytes = new Uint8Array(input);
      else throw new TypeError('Expected an ArrayBuffer or view');
      if (!this.#stream) { this.#reset(); this.#bomSeen = false; }
      this.#stream = Boolean(options.stream);
      const output = [];
      const emit = (point) => {
        if (!this.#bomSeen) {
          this.#bomSeen = true;
          if (point === 0xfeff && !this.#ignoreBOM) return;
        }
        output.push(String.fromCodePoint(point));
      };
      const invalid = () => {
        if (this.#fatal) throw new TypeError('Invalid UTF-8 sequence');
        emit(0xfffd);
      };
      for (let index = 0; index < bytes.length; index++) {
        const byte = bytes[index];
        if (!this.#needed) {
          if (byte <= 0x7f) { emit(byte); continue; }
          if (byte >= 0xc2 && byte <= 0xdf) { this.#needed = 1; this.#point = byte & 31; }
          else if (byte >= 0xe0 && byte <= 0xef) {
            this.#needed = 2; this.#point = byte & 15;
            if (byte === 0xe0) this.#lower = 0xa0;
            if (byte === 0xed) this.#upper = 0x9f;
          } else if (byte >= 0xf0 && byte <= 0xf4) {
            this.#needed = 3; this.#point = byte & 7;
            if (byte === 0xf0) this.#lower = 0x90;
            if (byte === 0xf4) this.#upper = 0x8f;
          } else invalid();
          continue;
        }
        if (byte < this.#lower || byte > this.#upper) {
          this.#reset(); invalid(); index--; continue;
        }
        this.#lower = 0x80; this.#upper = 0xbf;
        this.#point = this.#point << 6 | byte & 63;
        this.#seen++;
        if (this.#seen === this.#needed) { const point = this.#point; this.#reset(); emit(point); }
      }
      if (!this.#stream && this.#needed) { this.#reset(); invalid(); }
      return output.join('');
    }
  }
  return { TextEncoder, TextDecoder };
}

const symbols: Readonly<Record<string, string>> = {
  cdot: " · ", times: " × ", div: " ÷ ", pm: " ± ", sum: "∑", prod: "∏", int: "∫", infty: "∞",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", neq: "≠", approx: "≈", equiv: "≡", in: "∈",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", theta: "θ", lambda: "λ",
  mu: "μ", pi: "π", rho: "ρ", sigma: "σ", phi: "φ", omega: "ω", Delta: "Δ", Sigma: "Σ",
  to: "→", rightarrow: "→", leftarrow: "←", implies: "⇒", ldots: "…", cdots: "⋯",
  vert: "|", lvert: "|", rvert: "|", Vert: "‖", lVert: "‖", rVert: "‖",
  left: "", right: "", displaystyle: "", quad: " ", qquad: "  ", ",": " ", ";": " ", "!": "", " ": " ",
};
const superscripts = new Map([..."0123456789+-=()in"].map((char, index) => [char, [..."⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁱⁿ"][index]!]));
const subscripts = new Map([..."0123456789+-=()aeioruvx"].map((char, index) => [char, [..."₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑᵢₒᵣᵤᵥₓ"][index]!]));

/** Convert common TeX expressions to a readable, one-line terminal equation. */
export function formatMath(input: string): string {
  const source = input.trim().replace(/\s+/g, " ");
  let at = 0;
  const argument = (): string => {
    while (source[at] === " ") at++;
    if (source[at] === "{") {
      at++;
      return expression(true);
    }
    return atom();
  };
  const atom = (): string => {
    if (at >= source.length) return "";
    const char = source[at++]!;
    if (char !== "\\") return char;
    const command = /^[a-z]+/i.exec(source.slice(at))?.[0] ?? source[at] ?? "";
    at += command.length;
    if (command === "frac" || command === "dfrac" || command === "tfrac") return `(${argument()}) / (${argument()})`;
    if (command === "sqrt") return `√(${argument()})`;
    if (["text", "mathrm", "mathbf", "mathit", "operatorname"].includes(command)) return argument();
    if (Object.hasOwn(symbols, command)) {
      if (/^[a-z]+$/i.test(command) && source[at] === " ") at++;
      return symbols[command]!;
    }
    return /^[{}_%#&$]$/.test(command) ? command : "\\" + command;
  };
  const expression = (group = false): string => {
    let result = "";
    while (at < source.length) {
      const char = source[at]!;
      if (group && char === "}") { at++; break; }
      if (char === "{") { result += argument(); continue; }
      if (char === "^" || char === "_") {
        at++;
        const value = argument();
        const table = char === "^" ? superscripts : subscripts;
        const script = [...value].map(symbol => table.get(symbol));
        result += script.every(Boolean) ? script.join("") : `${char}(${value})`;
      } else result += atom();
    }
    return result;
  };
  return expression().replace(/ {2,}/g, " ").trim();
}

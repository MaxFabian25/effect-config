import { describe, expect, test } from "vite-plus/test";
import { readPowerShell } from "../src/powershell-commands.ts";
import { Command } from "../src/shell-commands.ts";

/** One line for each command, with the words split by `·`. A group comes before the command around it. */
const show = (commands: ReadonlyArray<Command>): ReadonlyArray<string> =>
  commands.map(
    Command.$match({
      Words: ({ words }) => words.join("·"),
      Group: ({ commands: inner }) => `(${show(inner).join("; ")})`,
    }),
  );

describe("readPowerShell", () => {
  test.each<[script: string, commands: string[]]>([
    ['a "b`"c" `d; e "C:\\"; f \'it\'\'s\'', ['a·b"c·d', "e·C:\\", "f·its"]],
    ["a | b && c || d & e\r\nf", ["a", "b", "c", "d", "e", "f"]],
    ["a `\n b `\r\n c", ["a·b·c"]],
    ["a <# b\nc #> d # e\nf#g", ["a·d", "f#g"]],
    ["a <# b\nc", ["a"]],
    ["a @'\nb'; c\n'@ d; e", ["a·\nb'; c·d", "e"]],
    ['a @"\nb "$(c)"; d\n"@; e', ["(c)", 'a·\nb "$()"; d', "e"]],
    ['a "x $(b "c d") y"', ["(b·c d)", "a·x $() y"]],
    ["a (b c) $(d) @(e)", ["(b·c)", "(d)", "(e)", "a·$()·$()·$()"]],
    ["a > b 2>&1 c 3>$null d1", ["a·c·d1"]],
    ["a b,\n  c\nd", ["a·b,·c", "d"]],
    [
      '& "a b.exe" c; . ./d.ps1; &e; & $f g; .$h i',
      ["a b.exe·c", "./d.ps1", "e", "$f·g", "$h·i"],
    ],
    ["7z x; 42; 0x1F; 1.5kb", ["7z·x"]],
    ['"a"; $b; $b.C; ${d e}; [f]$g; -not $h; !$i; @j', []],
    [
      "$a = b c; $a=d; $a += e; [f] $g = h; $i = $j = k; $l.M = n",
      ["b·c", "d", "e", "h", "k", "n"],
    ],
    ['$a = "b"; $c = 5; $d = [e]::f("g")', ["()"]],
    [
      "if (a) { b } elseif (c) { d } else { e }",
      ["(a)", "(b)", "(c)", "(d)", "(e)"],
    ],
    ["if ($a)\n{\n  b\n}\nelse\n{\n  c\n}", ["()", "(b)", "(c)"]],
    ["if ($a) { b } c", ["()", "(b)", "c"]],
    ["try { a } catch [B.C] { d } finally { e }", ["(a)", "(d)", "(e)"]],
    ["do { a } while (b); do { c } until (d)", ["(a)", "(b)", "(c)", "(d)"]],
    [
      "foreach ($a in b c) { d }; for ($i = 0; $i -lt 3; $i++) { e }; while ($f) { g }",
      ["(b·c)", "(d)", "()", "(e)", "()", "(g)"],
    ],
    [
      'switch ($a) { "b" { c } d { e } default { f } }',
      ["()", "((c); (e); (f))"],
    ],
    [
      "switch -Regex ($a) {\n'b' { c; break }\n{ d } { e }\nf { continue }\n}",
      ["()", "((c); (d); (e); ())"],
    ],
    ["function a-b($c) { d }; filter e { f }", ["()", "(d)", "(f)"]],
    ["param([Parameter(Mandatory)][string]$a, $b = 1) c", ["(())", "c"]],
    ["$a = { param($b) c }", ["((); c)"]],
    ["return a; exit 1; throw 'b'; break; continue", ["a"]],
    ["enum a { b\n c }; class d { [e] f() { g } }", ["()", "((); (g))"]],
    [
      "begin { a } process { b } end { c }; end d",
      ["(a)", "(b)", "(c)", "end·d"],
    ],
    ["@{ a = 1; b = c d; 'e' = { f } }", ["(c·d; (f))"]],
    ["@{\n  a = b |\n    c\n  d = $e\n}", ["(b; c)"]],
    ["$a.b((c d), $e).f('g')", ["((c·d))", "()"]],
    ['$a.Contains("b"); @("c"\n"d"); "e" -in $f', ["()", "()"]],
    ["a | foreach { b } | % { c }", ["a", "(b)", "(c)", "%"]],
    ["a ) b } c", ["a", "b", "c"]],
    ["a&&b||c", ["a", "b", "c"]],
    ["switch ($a) { .{ b }; c { d } }", ["()", "((b); (d))"]],
    ["1\na; 2\nb", ["a", "b"]],
    ["a 'b; c", ["a·b; c"]],
    ['a "b`', ["a·b"]],
    ["a >\nb", ["a", "b"]],
  ])("splits %j", (script, commands) => {
    expect(show(readPowerShell(script))).toEqual(commands);
  });
});

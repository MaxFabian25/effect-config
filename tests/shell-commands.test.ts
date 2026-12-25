import { describe, expect, test } from "vite-plus/test";
import { Command, readCommands } from "../src/shell-commands.ts";
import type { Shell } from "../src/shell-commands.ts";

/** One line for each command, with the words split by `·`. A group comes before the command around it. */
const show = (commands: ReadonlyArray<Command>): ReadonlyArray<string> =>
  commands.map(
    Command.$match({
      Words: ({ words }) => words.join("·"),
      Group: ({ commands: inner }) => `(${show(inner).join("; ")})`,
    }),
  );

describe("readCommands", () => {
  test.each<[script: string, commands: string[]]>([
    ["a 'b c' \"d e\" f\\ g", ["a·b c·d e·f g"]],
    ["a; b && c || d | e & f\ng", ["a", "b", "c", "d", "e", "f", "g"]],
    ["a \\\n b \\\r\n c", ["a·b·c"]],
    ["echo $HOME x$ y", ["echo·$HOME·x$·y"]],
    ["a # b; c\nd#e", ["a", "d#e"]],
    ["a hi>f 2>&1 b 3 &>g c <h", ["a·hi·b·3·c"]],
    ["a <(b c) d", ["(b·c)", "a·d"]],
    ["a <<< b c", ["a·c"]],
    ["(cd a; b) && c", ["(cd·a; b)", "c"]],
    ['a "$(b "c d")" e', ["(b·c d)", 'a·$(b "c d")·e']],
    ["a `b \\`c\\`` d", ["((c); b·`c`)", "a·`b \\`c\\``·d"]],
    ["a ${b:-'; }'}; c", ["a·${b:-'; }'}", "c"]],
    ['a "${b:-it\'s}"; c', ["a·${b:-it's}", "c"]],
    ['a "${b//\'"\'/}"; c', ["a·${b//'\"'/}", "c"]],
    ["a ${b:-${c}} $((1 << (2))) d", ["a·${b:-${c}}·$((1 << (2)))·d"]],
    ["x=1 a=(b c $(d)); e", ["(d)", "x=1·a=", "e"]],
    ["f() { a; }\nfunction g () { b; }", ["{·a", "}", "{·b", "}"]],
    [
      "ls !(a|b) @(c|d); if !(e); then f; fi",
      ["ls·!()·@()", "(e)", "if·!", "then·f", "fi"],
    ],
    ["(( a > (1) )) && b", ["()", "b"]],
    [
      "a; [[ b == (c|d) && e < f ]] && g; h",
      ["a", "[[·b·==·(c|d)·&&·e·<·f·]]", "g", "h"],
    ],
    ["[[ a ]]; b\n[[ c ]]\nd", ["[[·a·]]", "b", "[[·c·]]", "d"]],
    ["a [[ (b)", ["(b)", "a·[["]],
    [
      "case $x in a) b ;; (c|d) e ;& @(f|g)) h ;;& 'i)') j ;; esac; k",
      ["b", "e", "h", "j", "k"],
    ],
    ["case a in # c)\n  b) d\nesac\ne", ["d", "e"]],
    ["if case a in b) c ;; esac; then case d in esac; fi", ["c", "fi"]],
    ["case $x in a) case $y in b) c ;; esac ;; d) e ;; esac", ["c", "e"]],
    ["echo case x in; esac", ["echo·case·x·in", "esac"]],
    ["$(case a in b) c ;; esac) d", ["(c)", "$(case a in b) c ;; esac)·d"]],
    ["a <<X <<-'Y' b\nc\nX\nd\n\tY\ne", ["a·b", "e"]],
    ["a <<X\nb", ["a"]],
    ["a ) b", ["a", "b"]],
    ["a 'b", ["a·b"]],
    ['a "b $(c', ["(c)", "a·b $(c"]],
    ["a $'b\\'; c\\n' $\"d; e\"; f", ["a·b'; c\n·d; e", "f"]],
    ["a \"${b//$'\\''/}\" \"$'c\"; d", ["a·${b//$'\\''/}·$'c", "d"]],
    ["case $x in $')') a ;; esac; b", ["a", "b"]],
    ['[[ a == "]]" && b ]] && c', ["[[·a·==·]]·&&·b·]]", "c"]],
    ["[[ a && # don't\n b ]]; c", ["[[·a·&&·b·]]", "c"]],
  ])("splits %j", (script, commands) => {
    expect(show(readCommands(script))).toEqual(commands);
  });

  test.each<[shell: Shell, script: string, commands: string[]]>([
    ["powershell", 'a "b`"c" `d; e "C:\\"; f', ['a·b"c·d', "e·C:\\", "f"]],
    ["powershell", "$x=(a b); c # d", ["(a·b)", "$x=", "c"]],
    ["powershell", "a @'\nb'; c\n'@ d; e", ["a·@'\nb'; c\n'@·d", "e"]],
    ["powershell", "if ((a) -and b) { c }", ["((a); -and·b)", "if·{·c·}"]],
    ["powershell", "a <# b\nc #> d # e\nf $'g'", ["a·d", "f·$g"]],
    ["powershell", "a <# b\nc", ["a"]],
    ["cmd", "a it's ^& b & c # d", ["a·it's·&·b", "c·#·d"]],
    ["cmd", 'a "^" & b', ["a·^", "b"]],
    [
      "cmd",
      "REM a & b\n@rem c & d\n:: e & f\ng rem & remove",
      ["g·rem", "remove"],
    ],
  ])("splits the %s script %j", (shell, script, commands) => {
    expect(show(readCommands(script, shell))).toEqual(commands);
  });
});

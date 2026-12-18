// nofs-pwsh-guard
// block: powershell에서 Windows에 없거나 bash와 의미가 달라 반드시 실패하는 명령을 호출하면 차단한다.
//
// 검사는 fail-open이다. 핸들러 오류는 호출을 막지 않는다
// (tool_call 핸들러 오류는 도구를 막는 fail-safe이므로 try/catch로 감싼다).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

// 이 환경에서 존재하지 않아 반드시 실패하는 명령. 파이프 뒤에서도 실패하므로 위치 무관.
const GREP = "the grep tool"
const MISSING: Record<string, string> = {
  grep: GREP, egrep: GREP, fgrep: GREP,
  sed: "the edit tool or PowerShell -replace",
  awk: "PowerShell object pipeline (ForEach-Object, Select-Object)",
  cut: "PowerShell -split or Select-Object",
  uniq: "Select-Object -Unique or Sort-Object -Unique",
  head: "the read tool (limit) or Select-Object -First",
  tail: "the read tool (offset) or Select-Object -Last",
  xargs: "ForEach-Object", wc: "Measure-Object", which: "Get-Command",
  touch: "New-Item or Set-Content",
  chmod: "nothing (Windows). Use icacls only if permissions are really needed",
  chown: "nothing (Windows)",
  export: "$env:NAME = 'value'", unset: "Remove-Item Env:NAME",
  source: "dot-sourcing (. ./file.ps1)",
  basename: "Split-Path -Leaf", dirname: "Split-Path -Parent",
}

// find는 C:\Windows\System32\find.exe(문자열 검색 도구)라서 bash의 find 인자로는 항상 실패한다.
// 정상 find.exe 호출은 허용하고, 명확한 Unix 전용 옵션만 차단한다.
const UNIX_FIND_OPTION = /^-(name|iname|type|maxdepth|mindepth|exec|execdir|print|print0|delete)$/

// 따옴표와 주석을 인식해서 ; && || | 개행으로 명령을 나눈다.
function splitSegments(cmd: string): string[] {
  const segs: string[] = []
  let buf = ""
  let quote = ""
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote) {
      // 큰따옴표 안에서만 ` 가 다음 글자를 이스케이프한다.
      buf += ch === "`" && quote === '"' ? ch + (cmd[++i] ?? "") : ch
      if (ch === quote) quote = ""
    } else if (ch === "`") {
      buf += ch + (cmd[++i] ?? "")
    } else if (ch === "#" && (!buf || /\s$/.test(buf))) {
      // A line comment ends at the newline, not at a separator inside it.
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++
    } else if (ch === "<" && cmd[i + 1] === "#") {
      // 중첩 가능한 블록 주석 <# ... #> 은 공백 하나로 바꾼다.
      let depth = 1
      i++
      while (depth && i + 1 < cmd.length) {
        i++
        if (cmd.startsWith("<#", i)) { depth++; i++ }
        else if (cmd.startsWith("#>", i)) { depth--; i++ }
      }
      buf += " "
    } else if (ch === "'" || ch === '"') {
      quote = ch
      buf += ch
    } else if (ch === ";" || ch === "\n" || ch === "|" || (ch === "&" && cmd[i + 1] === "&")) {
      // && 는 두 글자를 건너뛴다. || 는 빈 세그먼트가 하나 더 생길 뿐이라 | 와 같이 처리한다.
      if (ch === "&") i++
      segs.push(buf)
      buf = ""
    } else {
      buf += ch
    }
  }
  segs.push(buf)
  return segs
}

// 반드시 실패하는 명령이면 차단 사유를 돌려준다.
function findViolation(cmd: string): string | null {
  for (const seg of splitSegments(cmd)) {
    const s = seg.replace(/^[\s&]+/, "")
    // 따옴표로 시작하면 & 로 호출할 때만 명령이다.
    if (/^["']/.test(s) && !/^\s*&/.test(seg)) continue
    const [, first = "", rest = ""] = s.match(/^("[^"]+"|'[^']+'|[^\s]+)([\s\S]*)$/) ?? []
    const name = first.replace(/^["']|["']$/g, "").toLowerCase()
    // 변수, 괄호, 스크립트 블록, 경로 호출 등은 명령 이름으로 취급하지 않는다.
    if (!/^[a-z][a-z0-9_-]*$/.test(name)) continue
    const args = rest.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []
    if (name in MISSING) {
      return `'${name}' does NOT EXIST on this Windows environment and will ALWAYS fail. Use: ${MISSING[name]}.`
    }
    if (name === "find" && args.some((arg) => UNIX_FIND_OPTION.test(arg))) {
      return `'find' is find.exe (string search), NOT bash find. It will ALWAYS fail with bash arguments. Use: the find tool (file search).`
    }
    if ((name === "rm" || name === "rmdir") && /(^|\s)-(rf|fr)(\s|$)/i.test(rest)) {
      return `'rm -rf' is a parameter ERROR in PowerShell. Use: Remove-Item -Recurse -Force.`
    }
  }
  return null
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event: any) => {
    try {
      const cmd: unknown = event.input?.command
      if (event.toolName !== "powershell" || typeof cmd !== "string") return
      const violation = findViolation(cmd)
      if (violation) {
        return { block: true, reason: `Blocked: this powershell command WILL FAIL on this system. Do not retry it. ${violation}` }
      }
    } catch {
      // fail-open
    }
  })
}

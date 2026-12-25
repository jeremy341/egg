// `egg completion <shell>`: a completion script for bash, zsh or PowerShell, built from the command
// table so a new command or option completes without anyone editing the scripts. The script is plain
// data and shell code: it never runs egg, reads no token and makes no request.

const SHELLS = ["bash", "zsh", "powershell"];

/** Command and option names are plain words. Anything else is left out rather than quoted into a script. */
const WORD = /^[a-z0-9][a-z0-9-]*$/;

/**
 * What can follow what. `next` maps a partly typed command ("" , "env", "env shared") to the words
 * that may come after it; `options` maps a command to its own options.
 */
export function completionData(commands, optionTypes, globalOptions) {
  const next = new Map([["", new Set(["help"])]]);
  const options = new Map();
  for (const command of commands) {
    const parts = command.name.split(" ");
    if (!parts.every((part) => WORD.test(part))) continue;
    parts.forEach((part, index) => {
      const before = parts.slice(0, index).join(" ");
      if (!next.has(before)) next.set(before, new Set());
      next.get(before).add(part);
    });
    const own = (command.options ?? []).filter((name) => WORD.test(name)).map((name) => `--${name}`);
    if (own.length) options.set(command.name, own);
  }
  const known = new Set(["help"]);
  for (const [before, words] of next) for (const word of words) known.add(before ? `${before} ${word}` : word);
  // The one argument with a fixed set of values worth offering.
  if (next.get("")?.has("completion")) next.set("completion", new Set(SHELLS));
  return {
    next: new Map([...next].map(([path, words]) => [path, [...words]])),
    options,
    known: [...known],
    global: [...globalOptions].filter((name) => WORD.test(name)).map((name) => `--${name}`),
    valueOptions: Object.entries(optionTypes)
      .filter(([name, kind]) => kind === "value" && WORD.test(name))
      .map(([name]) => `--${name}`),
  };
}

/** A shell function that prints the words listed for its argument. Works in bash 3.2 and zsh. */
function shellLookup(name, table) {
  const cases = [...table].map(([path, words]) => `    '${path}') echo '${words.join(" ")}' ;;`);
  return [`${name}() {`, `  case "$1" in`, ...cases, `  esac`, `}`].join("\n");
}

function shellTables(data) {
  return [
    shellLookup("_egg_next", data.next),
    shellLookup("_egg_options", data.options),
    `_egg_known() {\n  case "$1" in\n    ${data.known.map((path) => `'${path}'`).join("|")}) return 0 ;;\n  esac\n  return 1\n}`,
    `_egg_takes_value() {\n  case "$1" in\n    ${data.valueOptions.join("|")}) return 0 ;;\n  esac\n  return 1\n}`,
  ].join("\n\n");
}

function bashScript(data) {
  return `# egg completion for bash. Load it now:   source <(egg completion bash)
# or keep it in ~/.bashrc with that same line.

${shellTables(data)}

_egg_completion() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" previous="\${COMP_WORDS[COMP_CWORD-1]}" command="" word candidate i=1
  COMPREPLY=()
  while [ "$i" -lt "$COMP_CWORD" ]; do
    word="\${COMP_WORDS[i]}"
    case "$word" in
      =) i=$((i + 1)) ;;
      --*=*) ;;
      -*) if _egg_takes_value "$word" && [ "\${COMP_WORDS[i+1]}" != "=" ]; then i=$((i + 1)); fi ;;
      *) candidate="\${command:+$command }$word"
         if _egg_known "$candidate"; then command="$candidate"; fi ;;
    esac
    i=$((i + 1))
  done
  # A value is being typed: leave it to file name completion.
  if [ "$previous" = "=" ] || { [ "\${cur#-}" = "$cur" ] && _egg_takes_value "$previous"; }; then return 0; fi
  if [ "\${cur#-}" != "$cur" ]; then
    COMPREPLY=($(compgen -W "$(_egg_options "$command") ${data.global.join(" ")}" -- "$cur"))
  else
    COMPREPLY=($(compgen -W "$(_egg_next "$command")" -- "$cur"))
  fi
}

complete -o default -F _egg_completion egg
`;
}

function zshScript(data) {
  return `#compdef egg
# egg completion for zsh. After compinit:   source <(egg completion zsh)
# or save it as a file named _egg in a folder on your $fpath.

${shellTables(data)}

_egg() {
  local command="" word candidate list i=2
  while (( i < CURRENT )); do
    word=\${words[i]}
    case $word in
      --*=*) ;;
      -*) _egg_takes_value "$word" && (( i++ )) ;;
      *) candidate="\${command:+$command }$word"
         _egg_known "$candidate" && command=$candidate ;;
    esac
    (( i++ ))
  done
  if [[ \${words[CURRENT]} != -* ]] && _egg_takes_value "\${words[CURRENT-1]}"; then
    _files
    return
  fi
  if [[ \${words[CURRENT]} == -* ]]; then
    list="$(_egg_options "$command") ${data.global.join(" ")}"
  else
    list="$(_egg_next "$command")"
  fi
  if [[ -n \${list// /} ]]; then
    compadd -- \${=list}
  else
    _files
  fi
}

if [[ \${funcstack[1]} == _egg ]]; then
  _egg "$@"
else
  compdef _egg egg
fi
`;
}

function powershellScript(data) {
  const list = (words) => words.map((word) => `'${word}'`).join(", ");
  const table = (map) => [...map].map(([path, words]) => `    '${path}' = @(${list(words)})`).join("\n");
  return `# egg completion for PowerShell. Load it now:   egg completion powershell | Out-String | Invoke-Expression
# or add that line to your $PROFILE.

Register-ArgumentCompleter -Native -CommandName egg -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)

  $next = @{
${table(data.next)}
  }
  $options = @{
${table(data.options)}
  }
  $known = @(${list(data.known)})
  $takesValue = @(${list(data.valueOptions)})
  $global = @(${list(data.global)})

  # The finished words before the one being completed, without "egg" itself.
  $typed = @($commandAst.CommandElements | Where-Object { $_.Extent.EndOffset -lt $cursorPosition } | ForEach-Object { $_.Extent.Text })
  $command = ''
  for ($i = 1; $i -lt $typed.Count; $i++) {
    $word = $typed[$i]
    if ($word.StartsWith('-')) {
      if ($takesValue -contains $word) { $i++ }
      continue
    }
    $candidate = "$command $word".Trim()
    if ($known -contains $candidate) { $command = $candidate }
  }
  $previous = if ($typed.Count -gt 1) { $typed[$typed.Count - 1] } else { '' }
  if (-not $wordToComplete.StartsWith('-') -and $takesValue -contains $previous) { return }

  $words = if ($wordToComplete.StartsWith('-')) { @($options[$command]) + $global } else { @($next[$command]) }
  $words | Where-Object { $_ -and $_.StartsWith($wordToComplete) } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`;
}

/** The completion script for one shell, or null for a shell there is none for. */
export function completionScript(shell, data) {
  if (shell === "bash") return bashScript(data);
  if (shell === "zsh") return zshScript(data);
  if (shell === "powershell") return powershellScript(data);
  return null;
}

export const commands = [
  { name: "completion", args: ["shell"], description: "Print a tab completion script for bash, zsh or powershell.", runner: "completion", offline: true },
];

export const runners = {
  async completion(_nest, args, flags, out, _deps, _fail, kit) {
    const { COMMANDS, OPTION_TYPES, GLOBAL_OPTIONS } = await import("../egg-cli.mjs");
    const script = completionScript(args[0], completionData(COMMANDS, OPTION_TYPES, GLOBAL_OPTIONS));
    if (script === null) throw new kit.UsageError(`Choose a shell: ${SHELLS.join(", ")}.`);
    // Printed as is even when piped, because a shell reads it that way. --json wraps it.
    return out(flags.json ? kit.json({ shell: args[0], script }) : script);
  },
};

export const optionTypes = {};

#Requires -Version 7.0

$ErrorActionPreference = 'Continue'

$script:Root = ''
$script:Only = @()
$script:ListOnly = $false
$script:Attempted = 0
$script:FailedLabels = [System.Collections.Generic.List[string]]::new()
$script:SkippedLabels = [System.Collections.Generic.List[string]]::new()
$script:ShellFilePatterns = @('*.sh', 'scripts/*.sh', 'scripts/dev', '.githooks/*', '.envrc')

function Write-Usage {
    [Console]::Error.WriteLine('usage: dev.ps1 <fmt|fmt-check|lint|audit|test|test-live|coverage|docs|ci> [--list | --only LABEL,LABEL]')
}

function Find-Tool {
    param([string]$Name)

    $localBin = Join-Path $script:Root 'node_modules/.bin'
    $localNames = if ($IsWindows) { @("$Name.cmd", "$Name.exe") } else { @($Name) }
    foreach ($localName in $localNames) {
        $candidate = Join-Path $localBin $localName
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }

    $command = Get-Command -Name $Name -CommandType Application, ExternalScript -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($null -ne $command) {
        return $command.Source
    }

    return $null
}

function Invoke-Tool {
    param(
        [string]$Name,
        [string[]]$Arguments = @()
    )

    $tool = Find-Tool $Name
    if ($null -eq $tool) {
        throw "missing tool: $Name"
    }

    if ($null -eq $Arguments -or $Arguments.Count -eq 0) {
        & $tool
    } else {
        & $tool @Arguments
    }
    if ($LASTEXITCODE -ne 0) {
        throw "$Name exited with code $LASTEXITCODE"
    }
}

function Get-RepoFiles {
    param([string[]]$Patterns)

    $files = @(& git ls-files -c -o --exclude-standard @Patterns)
    if ($LASTEXITCODE -ne 0) {
        throw 'git ls-files failed'
    }
    return @($files | Where-Object { $_ -ne '' })
}

function Invoke-Over {
    param(
        [string[]]$Patterns,
        [string]$Tool,
        [string[]]$ToolArguments = @()
    )

    $files = @(Get-RepoFiles -Patterns $Patterns)
    if ($files.Count -eq 0) {
        return
    }
    Invoke-Tool -Name $Tool -Arguments (@($ToolArguments) + $files)
}

function Test-Wanted {
    param([string]$Label)

    if ($script:Only.Count -eq 0) {
        return $true
    }
    return $script:Only -contains $Label
}

function Invoke-Check {
    param(
        [string]$Label,
        [string[]]$Tools,
        [scriptblock]$Body
    )

    if ($script:ListOnly) {
        Write-Output $Label
        return
    }
    if (-not (Test-Wanted $Label)) {
        return
    }

    $missing = @()
    foreach ($tool in $Tools) {
        if ($null -eq (Find-Tool $tool)) {
            $missing += $tool
        }
    }

    Write-Output "-- $Label"
    if ($missing.Count -gt 0) {
        Write-Warning "skipping $Label`: missing $($missing -join ', ')"
        [void]$script:SkippedLabels.Add($Label)
        return
    }

    $script:Attempted += 1
    try {
        & $Body
    } catch {
        [Console]::Error.WriteLine("$Label failed: $($_.Exception.Message)")
        [void]$script:FailedLabels.Add($Label)
    }
}

function Invoke-TestTier {
    param([string]$Tier)

    $files = @(Get-RepoFiles -Patterns @("packages/*/test/$Tier/*.test.ts"))
    if ($files.Count -eq 0) {
        throw "no $Tier test files found"
    }
    Invoke-Tool -Name 'node' -Arguments (@('--test') + $files)
}

function Invoke-ShellLint {
    $shellcheck = Find-Tool 'shellcheck'
    if ($null -eq $shellcheck) {
        throw 'missing tool: shellcheck'
    }

    $failed = $false
    foreach ($file in @(Get-RepoFiles -Patterns $script:ShellFilePatterns)) {
        $directory = Split-Path -Parent $file
        $name = Split-Path -Leaf $file
        if ([string]::IsNullOrEmpty($directory)) {
            $directory = '.'
        }
        Push-Location -LiteralPath $directory
        try {
            & $shellcheck -x $name
            if ($LASTEXITCODE -ne 0) {
                $failed = $true
            }
        } finally {
            Pop-Location
        }
    }
    if ($failed) {
        throw 'shellcheck reported errors'
    }
}

function Invoke-Coverage {
    $coverageDir = 'generated/coverage'
    if (Test-Path -LiteralPath $coverageDir) {
        Remove-Item -LiteralPath $coverageDir -Recurse -Force -ErrorAction Stop
    }
    New-Item -ItemType Directory -Force -Path $coverageDir -ErrorAction Stop | Out-Null

    $unitFiles = @(Get-RepoFiles -Patterns @('packages/*/test/unit/*.test.ts'))
    if ($unitFiles.Count -eq 0) {
        throw 'no unit test files found'
    }
    $coverageArguments = @(
        '--test',
        '--experimental-test-coverage',
        '--test-coverage-include=packages/*/src/**',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=lcov',
        '--test-reporter-destination=generated/coverage/lcov.info'
    ) + $unitFiles
    Invoke-Tool -Name 'node' -Arguments $coverageArguments

    Invoke-Tool -Name 'genhtml' -Arguments @(
        '--branch-coverage',
        '--ignore-errors',
        'inconsistent,inconsistent',
        '--quiet',
        '--dark-mode',
        '--output-directory',
        'generated/coverage/html',
        'generated/coverage/lcov.info'
    )

    $node = Find-Tool 'node'
    if ($null -eq $node) {
        throw 'missing tool: node'
    }
    $summary = @(& $node 'scripts/coverage-summary.mjs' 'generated/coverage/lcov.info')
    if ($LASTEXITCODE -ne 0) {
        throw "node exited with code $LASTEXITCODE"
    }
    $summaryPath = Join-Path $script:Root 'generated/coverage/summary.md'
    [System.IO.File]::WriteAllLines($summaryPath, $summary, [System.Text.UTF8Encoding]::new($false))

    $piFiles = @(Get-RepoFiles -Patterns @('packages/*/test/pi/*.test.ts'))
    if ($piFiles.Count -eq 0) {
        throw 'no pi test files found'
    }
    Invoke-Tool -Name 'node' -Arguments (@('--test') + $piFiles)
}

function Invoke-FmtAction {
    Invoke-Check -Label 'nix-fmt' -Tools @('nixfmt') -Body {
        Invoke-Over -Patterns @('*.nix') -Tool 'nixfmt'
    }
    Invoke-Check -Label 'shell-fmt' -Tools @('shfmt') -Body {
        Invoke-Over -Patterns $script:ShellFilePatterns -Tool 'shfmt' -ToolArguments @('-i', '4', '-w')
    }
    Invoke-Check -Label 'toml-fmt' -Tools @('taplo') -Body {
        Invoke-Over -Patterns @('*.toml') -Tool 'taplo' -ToolArguments @('fmt')
    }
    Invoke-Check -Label 'yaml-fmt' -Tools @('yamlfmt') -Body {
        Invoke-Over -Patterns @('*.yml', '*.yaml') -Tool 'yamlfmt'
    }
    Invoke-Check -Label 'markdown' -Tools @('markdownlint-cli2') -Body {
        Invoke-Tool -Name 'markdownlint-cli2' -Arguments @('--fix')
    }
    Invoke-Check -Label 'spelling' -Tools @('typos') -Body {
        Invoke-Tool -Name 'typos' -Arguments @('-w')
    }
    Invoke-Check -Label 'biome-fmt' -Tools @('biome') -Body {
        Invoke-Tool -Name 'biome' -Arguments @('check', '--write', '.')
    }
}

function Invoke-FmtCheckAction {
    Invoke-Check -Label 'nix-fmt' -Tools @('nixfmt') -Body {
        Invoke-Over -Patterns @('*.nix') -Tool 'nixfmt' -ToolArguments @('--check')
    }
    Invoke-Check -Label 'shell-fmt' -Tools @('shfmt') -Body {
        Invoke-Over -Patterns $script:ShellFilePatterns -Tool 'shfmt' -ToolArguments @('-i', '4', '-d')
    }
    Invoke-Check -Label 'toml-fmt' -Tools @('taplo') -Body {
        Invoke-Over -Patterns @('*.toml') -Tool 'taplo' -ToolArguments @('fmt', '--check')
    }
    Invoke-Check -Label 'yaml-fmt' -Tools @('yamlfmt') -Body {
        Invoke-Over -Patterns @('*.yml', '*.yaml') -Tool 'yamlfmt' -ToolArguments @('-lint')
    }
    Invoke-Check -Label 'markdown' -Tools @('markdownlint-cli2') -Body {
        Invoke-Tool -Name 'markdownlint-cli2'
    }
    Invoke-Check -Label 'spelling' -Tools @('typos') -Body {
        Invoke-Tool -Name 'typos'
    }
    Invoke-Check -Label 'biome-fmt' -Tools @('biome') -Body {
        Invoke-Tool -Name 'biome' -Arguments @('ci', '--linter-enabled=false', '.')
    }
}

function Invoke-LintAction {
    Invoke-Check -Label 'nix-eval' -Tools @('nix') -Body {
        Invoke-Tool -Name 'nix' -Arguments @('flake', 'check', '--no-build', '--all-systems')
    }
    Invoke-Check -Label 'nix-idioms' -Tools @('statix') -Body {
        Invoke-Tool -Name 'statix' -Arguments @('check')
    }
    Invoke-Check -Label 'nix-dead' -Tools @('deadnix') -Body {
        Invoke-Over -Patterns @('*.nix') -Tool 'deadnix' -ToolArguments @('--fail')
    }
    Invoke-Check -Label 'shell-lint' -Tools @('shellcheck') -Body {
        Invoke-ShellLint
    }
    Invoke-Check -Label 'toml-lint' -Tools @('taplo') -Body {
        Invoke-Over -Patterns @('*.toml') -Tool 'taplo' -ToolArguments @('lint')
    }
    Invoke-Check -Label 'workflow-lint' -Tools @('actionlint') -Body {
        Invoke-Over -Patterns @('.github/workflows/*.yml', '.github/workflows/*.yaml') -Tool 'actionlint'
    }
    Invoke-Check -Label 'biome-lint' -Tools @('biome') -Body {
        Invoke-Tool -Name 'biome' -Arguments @('lint', '.')
    }
    Invoke-Check -Label 'typescript' -Tools @('node', 'tsc') -Body {
        Invoke-Tool -Name 'tsc' -Arguments @('--noEmit')
    }
}

function Invoke-TestAction {
    Invoke-Check -Label 'test-unit' -Tools @('node') -Body {
        Invoke-TestTier -Tier 'unit'
    }
    Invoke-Check -Label 'test-pi' -Tools @('node') -Body {
        Invoke-TestTier -Tier 'pi'
    }
}

function Invoke-TestLiveAction {
    Invoke-Check -Label 'test-live' -Tools @('node') -Body {
        Invoke-TestTier -Tier 'live'
    }
}

function Invoke-CoverageAction {
    Invoke-Check -Label 'coverage' -Tools @('node', 'genhtml') -Body {
        Invoke-Coverage
    }
}

function Invoke-DocsAction {
    Invoke-CoverageAction
    Invoke-Check -Label 'api-docs' -Tools @('node', 'typedoc') -Body {
        Invoke-Tool -Name 'typedoc'
    }
}

function Invoke-AuditAction {
    Invoke-Check -Label 'secrets' -Tools @('gitleaks') -Body {
        Invoke-Tool -Name 'gitleaks' -Arguments @('git', '--redact', '--no-banner', '--log-level', 'warn', '.')
    }
    Invoke-Check -Label 'vulns' -Tools @('osv-scanner') -Body {
        Invoke-Tool -Name 'osv-scanner' -Arguments @('scan', 'source', '--recursive', '--allow-no-lockfiles', '.')
    }
}

function Invoke-CIAction {
    Invoke-FmtCheckAction
    Invoke-LintAction
    Invoke-DocsAction
    Invoke-AuditAction
}

function Invoke-Action {
    param([string]$Name)

    if ($Name -ceq 'fmt') { Invoke-FmtAction; return }
    if ($Name -ceq 'fmt-check') { Invoke-FmtCheckAction; return }
    if ($Name -ceq 'lint') { Invoke-LintAction; return }
    if ($Name -ceq 'audit') { Invoke-AuditAction; return }
    if ($Name -ceq 'test') { Invoke-TestAction; return }
    if ($Name -ceq 'test-live') { Invoke-TestLiveAction; return }
    if ($Name -ceq 'coverage') { Invoke-CoverageAction; return }
    if ($Name -ceq 'docs') { Invoke-DocsAction; return }
    if ($Name -ceq 'ci') { Invoke-CIAction; return }
}

$rawArgs = @($args)
if ($rawArgs.Count -eq 0) {
    Write-Usage
    exit 1
}
$Action = [string]$rawArgs[0]
$index = 1
while ($index -lt $rawArgs.Count) {
    $argument = $rawArgs[$index]
    if ($argument -ceq '--list') {
        $script:ListOnly = $true
        $index++
        continue
    }
    if ($argument -ceq '--only') {
        if ($index + 1 -ge $rawArgs.Count) {
            [Console]::Error.WriteLine('dev.ps1: --only wants a LABEL,LABEL list')
            exit 1
        }
        $index++
        $onlyArgument = $rawArgs[$index]
        if ($onlyArgument -is [array]) {
            $onlyArgument = $onlyArgument -join ','
        }
        $tokens = @([string]$onlyArgument -split ',' | Where-Object { $_ -ne '' })
        if ($tokens.Count -eq 0) {
            [Console]::Error.WriteLine('dev.ps1: --only wants a LABEL,LABEL list')
            exit 1
        }
        $script:Only = $tokens
        $index++
        continue
    }
    Write-Usage
    exit 1
}

$knownActions = @('fmt', 'fmt-check', 'lint', 'audit', 'test', 'test-live', 'coverage', 'docs', 'ci')
if ($knownActions -cnotcontains $Action) {
    Write-Usage
    exit 1
}

$git = Get-Command -Name 'git' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $git) {
    [Console]::Error.WriteLine('dev.ps1: not inside a git repository')
    exit 1
}
$root = @(& $git.Source rev-parse --show-toplevel 2>$null)
if ($LASTEXITCODE -ne 0 -or $root.Count -eq 0) {
    [Console]::Error.WriteLine('dev.ps1: not inside a git repository')
    exit 1
}
$script:Root = ([string]$root[0]).Trim()
Set-Location -LiteralPath $script:Root

if ($script:ListOnly) {
    Invoke-Action $Action
    exit 0
}

if ($script:Only.Count -gt 0) {
    $script:ListOnly = $true
    $available = @(Invoke-Action $Action)
    $script:ListOnly = $false
    foreach ($want in $script:Only) {
        if ($available -cnotcontains $want) {
            [Console]::Error.WriteLine("dev.ps1 ${Action}: no check named '$want' (--list shows them)")
            exit 1
        }
    }
}

Invoke-Action $Action

if ($script:FailedLabels.Count -gt 0) {
    [Console]::Error.WriteLine("dev.ps1 ${Action}: failed $($script:FailedLabels -join ' ')")
    exit 1
}
if ($script:Attempted -eq 0) {
    [Console]::Error.WriteLine("dev.ps1 ${Action}: no available tools for any check")
    exit 1
}
if ($script:SkippedLabels.Count -gt 0) {
    Write-Warning "${Action}: skipped $($script:SkippedLabels -join ', ')"
}
exit 0

# getmcp installer for Windows (PowerShell 5.1 or 7+).
#   irm https://getmcp.sh/install.ps1 | iex
#   $env:GETMCP_AGENT = 'cursor'; irm https://getmcp.sh/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://getmcp.sh/install.ps1))) -Agent claude-code
#
# What it does (no admin rights, nothing outside $GETMCP_HOME unless you pass -Agent):
#   1. checks git, a security-patched Node.js LTS (22.24+, 24.24+ or 26.15+) and npm
#   2. clones (or updates) getmcp into $GETMCP_HOME\getmcp at the latest release tag (or main)
#   3. installs dependencies and builds
#   4. writes a small launcher at $GETMCP_HOME\bin\getmcp.cmd
#   5. runs `getmcp doctor`
#   6. with -Agent <id> (or $env:GETMCP_AGENT), runs `getmcp setup --agent <id>` to register getmcp with that agent
#
# Settings (environment variables):
#   GETMCP_HOME   install root            (default: %USERPROFILE%\.getmcp)
#   GETMCP_REPO   git URL or local path   (default: https://github.com/0xRobinR/getmcp.sh.git)
#   GETMCP_REF    tag or branch           (default: newest v* tag, else main)
#   GETMCP_AGENT  same as -Agent
param(
  [string]$Agent = $env:GETMCP_AGENT
)

# Everything runs in a child scope so `irm | iex` leaves no settings or variables behind in your session.
& {
Set-StrictMode -Version 2
# Native commands are checked through $LASTEXITCODE; 'Stop' would turn harmless stderr output into errors on PowerShell 5.1.
$ErrorActionPreference = 'Continue'

function Say([string]$msg) { Write-Host "getmcp-install: $msg" }
# throw, not exit: under `irm | iex`, exit would close the user's PowerShell window.
function Die([string]$msg) { throw "getmcp-install: error: $msg" }
function Need([string]$cmd, [string]$hint) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { Die "$cmd is required. $hint" }
}
# Run a native command; fail with a message when it exits non-zero.
function Invoke-Native([string]$what, [scriptblock]$block) {
  & $block
  if ($LASTEXITCODE -ne 0) { Die "$what failed (exit code $LASTEXITCODE)." }
}

$GetmcpHome = if ($env:GETMCP_HOME) { $env:GETMCP_HOME } else { Join-Path $env:USERPROFILE '.getmcp' }
$Repo = if ($env:GETMCP_REPO) { $env:GETMCP_REPO } else { 'https://github.com/0xRobinR/getmcp.sh.git' }
$Ref = $env:GETMCP_REF
$Dir = Join-Path $GetmcpHome 'getmcp'
$Bin = Join-Path $GetmcpHome 'bin'

Need git 'Install Git for Windows from https://git-scm.com and run this again.'
# Lowest supported version per Node.js LTS line: each line's latest security release.
# Keep in step with "engines" in package.json (a test checks this).
$NodeMinimums = @('22.24.0', '24.24.0', '26.15.0')
$nodeHelp = "getmcp needs a Node.js LTS release with current security fixes: $(($NodeMinimums | ForEach-Object { "$_+" }) -join ', ')"
Need node "$nodeHelp. Install it from https://nodejs.org and run this again."
Need npm 'npm comes with Node.js; reinstall Node.js from https://nodejs.org.'
$nodeVersion = [version](& node -p process.versions.node)
$mins = $NodeMinimums | ForEach-Object { [version]$_ }
$lineMin = $mins | Where-Object { $_.Major -eq $nodeVersion.Major } | Select-Object -First 1
$newestLine = ($mins | ForEach-Object { $_.Major } | Measure-Object -Maximum).Maximum
$nodeOk = if ($lineMin) { $nodeVersion -ge $lineMin } else { $nodeVersion.Major -gt $newestLine }
if (-not $nodeOk) { Die "$nodeHelp (found v$nodeVersion). Update it from https://nodejs.org or your version manager." }

if (-not $Ref) {
  $tags = & git ls-remote --tags --refs $Repo 'v*' 2>$null
  if ($LASTEXITCODE -eq 0 -and $tags) {
    $Ref = $tags |
      ForEach-Object { ($_ -split 'refs/tags/')[1] } |
      Where-Object { $_ -match '^v\d+\.\d+\.\d+$' } |
      Sort-Object { [version]($_.Substring(1)) } -Descending |
      Select-Object -First 1
  }
  if (-not $Ref) { $Ref = 'main' }
}

New-Item -ItemType Directory -Force -Path $GetmcpHome -ErrorAction Stop | Out-Null
if (Test-Path (Join-Path $Dir '.git')) {
  $dirty = & git -C $Dir status --porcelain --untracked-files=no
  if ($dirty) { Die "$Dir has local changes; not updating it. Commit or discard them, or set GETMCP_HOME to install elsewhere." }
  Say "updating $Dir to $Ref"
  Invoke-Native 'git fetch' { git -C $Dir fetch --quiet --depth 1 origin $Ref }
  Invoke-Native 'git checkout' { git -C $Dir checkout --quiet --detach FETCH_HEAD }
} elseif (Test-Path $Dir) {
  Die "$Dir exists but is not a getmcp checkout. Move it away or set GETMCP_HOME."
} else {
  Say "installing getmcp $Ref into $Dir"
  Invoke-Native 'git clone' { git clone --quiet --depth 1 --branch $Ref $Repo $Dir }
}

Say 'installing dependencies and building (this can take a minute)'
Push-Location $Dir
try {
  & npm ci --no-audit --no-fund --no-update-notifier --loglevel=error | Out-Null
  if ($LASTEXITCODE -ne 0) { Die "npm ci failed. Run 'cd $Dir; npm ci' to see the error." }
  & npm run --silent build
  if ($LASTEXITCODE -ne 0) { Die "build failed. Run 'cd $Dir; npm run build' to see the error." }
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Force -Path $Bin -ErrorAction Stop | Out-Null
$Launcher = Join-Path $Bin 'getmcp.cmd'
$Cli = Join-Path $Dir 'dist\cli.js'
# Everything on one line, with explicit exit codes: cmd.exe reads batch files line by line, so it never goes
# back to the file after node exits (`getmcp uninstall --purge` deletes it), and a bare `exit /b` or `goto :eof`
# would report 0 even when node failed. getmcp only exits with 0 or 1.
Set-Content -Path $Launcher -Encoding Ascii -ErrorAction Stop -Value "@echo off`r`nnode `"$Cli`" %* && exit /b 0 || exit /b 1"

Say 'running health check'
& $Launcher doctor
if ($LASTEXITCODE -ne 0) { Die 'health check failed; see the fixes above.' }

if ($Agent) {
  & $Launcher setup --agent $Agent
  if ($LASTEXITCODE -ne 0) { Die "getmcp setup --agent $Agent failed; see above." }
}

Write-Host ''
Say "done. getmcp $(& $Launcher version) is installed."
Say "launcher: $Launcher"
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($env:Path -split ';') -contains $Bin) -and -not (($userPath -split ';') -contains $Bin)) {
  Say "to use 'getmcp' from any terminal, run this once and open a new terminal:"
  Say "  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ';$Bin', 'User')"
}
if (-not $Agent) { Say "next: $Launcher setup --agent <claude-code|codex|cursor|windsurf|vscode|claude-desktop|gemini-cli|openclaw>   (or --detect / --print)" }
}

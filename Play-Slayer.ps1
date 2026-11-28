# Slayer Hub: authenticated, fast-forward-only source updater.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$logDir = Join-Path $env:LOCALAPPDATA 'Slayer Hub\Logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$launcherLog = Join-Path $logDir 'Launcher.log'
function Log-Launcher([string]$message) { Add-Content -LiteralPath $launcherLog -Value "$(Get-Date -Format o) $message" -ErrorAction SilentlyContinue }
$script:UpdateSucceeded = $false
$mutex = New-Object System.Threading.Mutex($false, 'Local\SlayerHubGitLauncher')
$ownsMutex = $false
try { $ownsMutex = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $ownsMutex = $true }
if (-not $ownsMutex) { Write-Warning 'Slayer Hub launcher is already running.'; $mutex.Dispose(); exit 0 }
function Update-Source {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        Write-Warning 'Git is not installed. Playing local files only.'
        return
    }
    $root = & git rev-parse --show-toplevel 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $root -or
        [IO.Path]::GetFullPath($root) -ne [IO.Path]::GetFullPath($PSScriptRoot)) {
        Write-Warning 'This is not a Git checkout. Clone GrantConnor/Slayer once to enable updates.'
        return
    }
    $remote = & git remote get-url origin
    if ($LASTEXITCODE -ne 0 -or $remote -notmatch '^(https://github\.com/GrantConnor/Slayer(?:\.git)?/?|git@github\.com:GrantConnor/Slayer(?:\.git)?)$') {
        Write-Warning 'Unexpected Git remote. Skipping update.'
        return
    }
    $branch = & git branch --show-current
    if ($LASTEXITCODE -ne 0 -or $branch -ne 'main') {
        Write-Warning 'Not on main. Skipping update to protect your work.'
        return
    }
    $dirty = & git status --porcelain --untracked-files=no
    if ($LASTEXITCODE -ne 0 -or $dirty) {
        Write-Warning 'Local tracked changes found. Skipping update to protect your work.'
        return
    }
    Write-Host 'Checking Slayer Hub for updates...'
    $oldPrompt = $env:GIT_TERMINAL_PROMPT
    $oldInteractive = $env:GCM_INTERACTIVE
    try {
        $env:GIT_TERMINAL_PROMPT = '0'
        $env:GCM_INTERACTIVE = 'never'
        & git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 fetch --no-tags origin main
        if ($LASTEXITCODE -ne 0) {
            Write-Warning 'Update check failed. Playing the local version. To renew access, run git fetch origin main manually.'
            return
        }
        $before = & git rev-parse HEAD
        & git merge --ff-only FETCH_HEAD
        if ($LASTEXITCODE -ne 0) {
            Write-Warning 'Cannot fast-forward. No reset or forced update performed.'
            return
        }
        $after = & git rev-parse HEAD
        $script:UpdateSucceeded = $true
        Log-Launcher "Git update: $before -> $after"
        if ($before -eq $after) { Write-Host 'No incoming update.' }
        else { Write-Host "Slayer Hub updated: $after" }
    } finally {
        $env:GIT_TERMINAL_PROMPT = $oldPrompt
        $env:GCM_INTERACTIVE = $oldInteractive
    }
}
try {
    Log-Launcher "Launcher started; update restart=$env:SLAYER_RESTART_FROM_UPDATE"
    $beforeUpdate = if (Get-Command git -ErrorAction SilentlyContinue) { & git rev-parse HEAD 2>$null }
    Update-Source
    $afterUpdate = if (Get-Command git -ErrorAction SilentlyContinue) { & git rev-parse HEAD 2>$null }
    $env:SLAYER_AUTO_UPDATE_BLOCKED = '0'
    if ($env:SLAYER_RESTART_FROM_UPDATE -eq '1' -and (-not $script:UpdateSucceeded -or $beforeUpdate -eq $afterUpdate)) {
        $env:SLAYER_AUTO_UPDATE_BLOCKED = '1'
        Log-Launcher 'Automatic update did not advance local revision; preventing restart loop.'
    }
    if (-not (Get-Command node -ErrorAction SilentlyContinue) -or
        -not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
        throw 'Install Node.js LTS before launching Slayer Hub.'
    }
    foreach ($file in @('package.json','main.js','preload.js','updater.js','Slayer.html','Splash.html','Loading.gif','assets/interface/gold.png')) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing game file: $file" }
    }
    $pkg = Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json
    $spec = [ordered]@{ dependencies=$pkg.dependencies; devDependencies=$pkg.devDependencies }
    $fingerprint = $spec | ConvertTo-Json -Depth 20 -Compress
    $marker = 'node_modules/.slayer-dependencies.json'
    $installed = ''
    if (Test-Path -LiteralPath $marker) { $installed = Get-Content -LiteralPath $marker -Raw }
    if (-not (Test-Path -LiteralPath 'node_modules/electron/dist/electron.exe') -or $installed.Trim() -ne $fingerprint) {
        Write-Host 'Installing required game dependencies...'
        # Ignore legacy lock files without modifying the tracked checkout.
        & npm.cmd install --no-package-lock --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed. Check your internet connection and npm output.' }
        if (-not (Test-Path -LiteralPath 'node_modules/electron/dist/electron.exe')) { throw 'Electron installation is incomplete.' }
        Set-Content -LiteralPath $marker -Value $fingerprint -Encoding UTF8
    }
    Write-Host "Launching Slayer Hub Alpha $($pkg.version)"
    # Keep the launcher alive to supervise a saved automatic restart.
    $electron = Join-Path $PSScriptRoot 'node_modules\electron\dist\electron.exe'
    # Keep the game's handles separate from the outer launcher's captured output.
    $logDir = Join-Path $env:LOCALAPPDATA 'Slayer Hub\Logs'
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    $gameLog = Join-Path $logDir 'Game.log'
    $errorLog = Join-Path $logDir 'Game-error.log'
    $env:SLAYER_LAUNCHER_SUPERVISED = '2'
    $markerPath = Join-Path $logDir ('restart-' + [Guid]::NewGuid().ToString('N') + '.request')
    $env:SLAYER_RESTART_MARKER = $markerPath
    Log-Launcher "Launching Alpha $($pkg.version); restart marker=$markerPath"
    $game = Start-Process -FilePath $electron -ArgumentList '.' -WorkingDirectory $PSScriptRoot -RedirectStandardOutput $gameLog -RedirectStandardError $errorLog -PassThru
    Write-Host "Game diagnostics: $logDir"
    # Electron returns 42 only after a successful save and requested update.
    $game.WaitForExit()
    $code = $game.ExitCode
    Log-Launcher "Electron exited: $code"
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
        $requested = (Get-Content -LiteralPath $markerPath -Raw).Trim()
        Remove-Item -LiteralPath $markerPath -Force
        if ($requested -match '^[a-f0-9]{40}
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
) { Log-Launcher "Saved restart request accepted: $requested"; exit 42 }
        throw 'Invalid restart request; refusing automatic restart.'
    }
    if ($code -eq 42) { throw 'Update exit code received without a saved restart request.' }
    if ($code -ne 0) { throw "Electron exited (code $code). See $errorLog" }
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
# Keep native Docker CLI stderr from becoming a terminating PowerShell error;
# the script handles its exit code and prints its own actionable diagnostics.
$PSNativeCommandUseErrorActionPreference = $false

function Stop-WithMessage {
    param([Parameter(Mandatory)][string]$Message)

    Write-Host $Message -ForegroundColor Red
    exit 1
}

function Get-ConfiguredPort {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$EnvFile,
        [Parameter(Mandatory)][int]$Default
    )

    $value = [Environment]::GetEnvironmentVariable($Name, "Process")
    if (-not $value -and (Test-Path -LiteralPath $EnvFile)) {
        $line = Get-Content -LiteralPath $EnvFile | Where-Object {
            $_ -match "^\s*$([regex]::Escape($Name))\s*="
        } | Select-Object -First 1

        if ($line) {
            $value = ($line -split "=", 2)[1].Trim().Trim('"').Trim("'")
        }
    }

    $port = $Default
    if ($value -and (-not [int]::TryParse($value, [ref]$port) -or $port -lt 1 -or $port -gt 65535)) {
        Stop-WithMessage "Invalid $Name value '$value'. Set it to a port from 1 to 65535 in backend/.env."
    }

    return $port
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$backendDir = Join-Path $repoRoot "backend"
$webDir = Join-Path $repoRoot "web"
$envFile = Join-Path $backendDir ".env"
$envExample = Join-Path $backendDir ".env.example"
$composeFile = Join-Path $backendDir "docker-compose.yml"

Push-Location $repoRoot
try {
    $dockerCommand = Get-Command "docker" -ErrorAction SilentlyContinue
    if (-not $dockerCommand) {
        Stop-WithMessage @"
Docker CLI was not found. Install Docker Desktop, open it, and wait until Docker Engine displays "Engine running".
The Linux containers engine is required. Then run this command again.
"@
    }

    $previousErrorActionPreference = $ErrorActionPreference
    try {
        # Windows PowerShell 5 treats native stderr as an error record. Keep it
        # non-terminating here so the daemon failure can be reported clearly.
        $ErrorActionPreference = "Continue"
        $dockerOs = (& docker info --format "{{.OSType}}" 2>$null | Out-String).Trim()
        $dockerInfoExitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousErrorActionPreference
    }

    if ($dockerInfoExitCode -ne 0 -or -not $dockerOs) {
        Stop-WithMessage @"
Docker Engine is unavailable. Open Docker Desktop and wait until it displays "Engine running", then try again.
The Linux containers engine is required. This script will not start Docker Desktop or change Docker contexts.
"@
    }
    if ($dockerOs -ne "linux") {
        Stop-WithMessage @"
Docker Engine is running with the '$dockerOs' container engine. M.A.N.T.A. requires the Linux containers engine.
Switch Docker Desktop to Linux containers, wait until Docker Engine displays "Engine running", then run this command again.
"@
    }

    & docker compose version *> $null
    if ($LASTEXITCODE -ne 0) {
        Stop-WithMessage "Docker Compose is unavailable. Update Docker Desktop so the 'docker compose' command is installed."
    }

    if (-not (Get-Command "node" -ErrorAction SilentlyContinue) -or -not (Get-Command "npm" -ErrorAction SilentlyContinue)) {
        Stop-WithMessage "Node.js and npm are required for the web portal. Install a supported Node.js release, reopen PowerShell, and run this command again."
    }

    if (-not (Test-Path -LiteralPath $envFile)) {
        if (-not (Test-Path -LiteralPath $envExample)) {
            Stop-WithMessage "The development environment template was not found: $envExample"
        }
        Copy-Item -LiteralPath $envExample -Destination $envFile
        Write-Host "Created backend/.env from backend/.env.example. Review its development defaults before using external services."
    }

    if (-not (Test-Path -LiteralPath $composeFile)) {
        Stop-WithMessage "Docker Compose configuration was not found: $composeFile"
    }

    & docker compose --env-file $envFile -f $composeFile config --quiet
    if ($LASTEXITCODE -ne 0) {
        Stop-WithMessage "Docker Compose configuration validation failed. Check backend/.env and backend/docker-compose.yml."
    }

    if (-not (Test-Path -LiteralPath (Join-Path $webDir "node_modules"))) {
        Write-Host "Installing frontend dependencies with npm ci..."
        Push-Location $webDir
        try {
            & npm.cmd ci
            if ($LASTEXITCODE -ne 0) {
                Stop-WithMessage "Frontend dependency installation failed (npm ci exited with code $LASTEXITCODE)."
            }
        }
        finally {
            Pop-Location
        }
    }

    $apiPort = Get-ConfiguredPort -Name "APP_PORT" -EnvFile $envFile -Default 8000
    $keycloakPort = Get-ConfiguredPort -Name "KEYCLOAK_PORT" -EnvFile $envFile -Default 8080

    Write-Host "Starting the M.A.N.T.A. Docker Compose services..."
    & docker compose --env-file $envFile -f $composeFile up --detach --build
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Compose startup failed. Current service state:"
        & docker compose --env-file $envFile -f $composeFile ps --all
        Stop-WithMessage "Docker Compose could not start the M.A.N.T.A. services. Review the output above."
    }

    $apiUrl = "http://localhost:$apiPort/health"
    $keycloakReadyUrl = "http://localhost:$keycloakPort/health/ready"
    $deadline = (Get-Date).AddSeconds(180)
    $apiReady = $false
    $keycloakReady = $false

    Write-Host "Waiting for the backend API and Keycloak to become ready (up to 3 minutes)..."
    while ((Get-Date) -lt $deadline -and (-not $apiReady -or -not $keycloakReady)) {
        if (-not $apiReady) {
            try {
                $response = Invoke-WebRequest -Uri $apiUrl -TimeoutSec 4 -UseBasicParsing
                $apiReady = $response.StatusCode -ge 200 -and $response.StatusCode -lt 300
            }
            catch { }
        }

        if (-not $keycloakReady) {
            try {
                $response = Invoke-WebRequest -Uri $keycloakReadyUrl -TimeoutSec 4 -UseBasicParsing
                $keycloakReady = $response.StatusCode -ge 200 -and $response.StatusCode -lt 300
            }
            catch { }
        }

        if (-not $apiReady -or -not $keycloakReady) {
            Start-Sleep -Seconds 3
        }
    }

    if (-not $apiReady -or -not $keycloakReady) {
        Write-Host "Compose service state:"
        & docker compose --env-file $envFile -f $composeFile ps --all
        Stop-WithMessage "The API or Keycloak did not become ready within 3 minutes. Review service state above and use 'docker compose --env-file backend/.env -f backend/docker-compose.yml logs' for details."
    }

    Write-Host "Backend API: http://localhost:$apiPort (OpenAPI: http://localhost:$apiPort/docs)"
    Write-Host "Keycloak:    http://localhost:$keycloakPort"
    Write-Host "Web portal:  http://localhost:3000"
    Write-Host "Starting Next.js. Press Ctrl+C to stop the web server; Docker services remain running."

    Push-Location $webDir
    try {
        & npm.cmd run dev
        if ($LASTEXITCODE -ne 0) {
            Stop-WithMessage "The Next.js development server exited with code $LASTEXITCODE."
        }
    }
    finally {
        Pop-Location
    }
}
finally {
    Pop-Location
}

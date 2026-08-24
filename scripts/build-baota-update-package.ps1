[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

$projectRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$releaseDir = Join-Path $projectRoot "release"
$stageRoot = Join-Path $releaseDir (".baota-update-stage-" + [System.Guid]::NewGuid().ToString("N"))
$payloadDir = Join-Path $stageRoot "payload"
$bundleDir = Join-Path $stageRoot "webcodex-update"
$archivePath = Join-Path $releaseDir "webcodex-baota-update-0.0.1-r5-pm2-hotfix.zip"

New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
New-Item -ItemType Directory -Path $stageRoot | Out-Null
New-Item -ItemType Directory -Path $bundleDir | Out-Null

$releaseFull = [System.IO.Path]::GetFullPath($releaseDir).TrimEnd('\', '/')
$stageFull = [System.IO.Path]::GetFullPath($stageRoot)
$expectedPrefix = $releaseFull + [System.IO.Path]::DirectorySeparatorChar
if (-not $stageFull.StartsWith($expectedPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Unsafe staging path: $stageFull"
}

try {
    Push-Location $projectRoot
    try {
        $packOutput = npm pack --ignore-scripts --json --pack-destination $stageRoot
        if ($LASTEXITCODE -ne 0) {
            throw "npm pack failed with exit code $LASTEXITCODE"
        }
    }
    finally {
        Pop-Location
    }

    $packResult = $packOutput | ConvertFrom-Json
    if ($packResult.Count -ne 1 -or -not $packResult[0].filename) {
        throw "Could not determine npm package filename."
    }

    $tarball = Join-Path $stageRoot $packResult[0].filename
    & tar -xzf $tarball -C $stageRoot
    if ($LASTEXITCODE -ne 0) {
        throw "Could not extract runtime package."
    }

    $npmPackageDir = Join-Path $stageRoot "package"
    if (-not (Test-Path -LiteralPath $npmPackageDir -PathType Container)) {
        throw "Extracted npm package directory is missing."
    }
    Move-Item -LiteralPath $npmPackageDir -Destination $payloadDir

    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/package.runtime.json") -Destination (Join-Path $payloadDir "package.json") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "package-lock.json") -Destination (Join-Path $payloadDir "package-lock.json") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/ecosystem.config.cjs") -Destination (Join-Path $payloadDir "ecosystem.config.cjs") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/.env.example") -Destination (Join-Path $payloadDir ".env.example") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/install.sh") -Destination (Join-Path $payloadDir "install.sh") -Force
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/README_BAOTA.md") -Destination (Join-Path $payloadDir "README_BAOTA.md") -Force

    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    foreach ($shellScript in @(
        (Join-Path $payloadDir "install.sh"),
        (Join-Path $projectRoot "deploy/baota/update.sh")
    )) {
        $content = [System.IO.File]::ReadAllText($shellScript).Replace("`r`n", "`n")
        if ($shellScript.StartsWith($payloadDir, [System.StringComparison]::OrdinalIgnoreCase)) {
            [System.IO.File]::WriteAllText($shellScript, $content, $utf8NoBom)
        }
    }

    $requiredPayload = @(
        "package.json",
        "package-lock.json",
        "ecosystem.config.cjs",
        "src/server/main.js",
        "scratch/asar/webview/index.html"
    )
    foreach ($relativePath in $requiredPayload) {
        if (-not (Test-Path -LiteralPath (Join-Path $payloadDir $relativePath) -PathType Leaf)) {
            throw "Update payload is missing $relativePath"
        }
    }
    foreach ($forbiddenPath in @(".env", "data", "logs", "initial-login.txt", "node_modules")) {
        if (Test-Path -LiteralPath (Join-Path $payloadDir $forbiddenPath)) {
            throw "Update payload unexpectedly contains $forbiddenPath"
        }
    }

    $payloadArchive = Join-Path $bundleDir "payload.tar.gz"
    Push-Location $payloadDir
    try {
        & tar -czf $payloadArchive .
        if ($LASTEXITCODE -ne 0) {
            throw "Could not create update payload."
        }
    }
    finally {
        Pop-Location
    }

    $payloadHash = (Get-FileHash -LiteralPath $payloadArchive -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText(
        (Join-Path $bundleDir "payload.sha256"),
        "$payloadHash  payload.tar.gz`n",
        $utf8NoBom
    )
    $updateScriptContent = [System.IO.File]::ReadAllText((Join-Path $projectRoot "deploy/baota/update.sh")).Replace("`r`n", "`n")
    [System.IO.File]::WriteAllText((Join-Path $bundleDir "update.sh"), $updateScriptContent, $utf8NoBom)
    Copy-Item -LiteralPath (Join-Path $projectRoot "deploy/baota/README_UPDATE.md") -Destination (Join-Path $bundleDir "README_UPDATE.md") -Force

    if (Test-Path -LiteralPath $archivePath -PathType Leaf) {
        Remove-Item -LiteralPath $archivePath -Force
    }
    Compress-Archive -LiteralPath $bundleDir -DestinationPath $archivePath -CompressionLevel Optimal

    $archiveHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    [System.IO.File]::WriteAllText(
        "$archivePath.sha256",
        "$archiveHash  $([System.IO.Path]::GetFileName($archivePath))`n",
        $utf8NoBom
    )
    [PSCustomObject]@{
        Archive = $archivePath
        Size = (Get-Item -LiteralPath $archivePath).Length
        SHA256 = $archiveHash
        PayloadSHA256 = $payloadHash
        PackedFiles = $packResult[0].entryCount
    } | ConvertTo-Json -Compress
}
finally {
    if (Test-Path -LiteralPath $stageFull -PathType Container) {
        $verifiedStage = [System.IO.Path]::GetFullPath($stageFull)
        if (-not $verifiedStage.StartsWith($expectedPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing to clean unsafe staging path: $verifiedStage"
        }
        # Windows PowerShell can report transient DirectoryNotFound errors while
        # walking deeply nested npm package paths even after those entries were
        # already removed. Cleanup must not invalidate an archive that was
        # successfully created and hashed.
        Remove-Item -LiteralPath $verifiedStage -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $verifiedStage -PathType Container) {
            Write-Warning "Could not fully clean staging directory: $verifiedStage"
        }
    }
}

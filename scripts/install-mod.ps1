param(
    [string]$ModsDirectory,
    [ValidatePattern('^\d+\.\d+(\.\d+)?$')][string]$MinecraftVersion = '26.2'
)
$ErrorActionPreference = 'Stop'

if (!$ModsDirectory) {
    if ($MinecraftVersion -ne '26.2') { throw 'Specify the instance with -ModsDirectory.' }
    $candidates = @(foreach ($launcher in Get-ChildItem -LiteralPath 'G:\Game' -Directory) {
        $versions = Join-Path $launcher.FullName '.minecraft/versions'
        if (Test-Path -LiteralPath $versions) {
            foreach ($version in Get-ChildItem -LiteralPath $versions -Directory -Filter '*26.2*') {
                $mods = Join-Path $version.FullName 'mods'
                if (Test-Path -LiteralPath $mods -PathType Container) { $mods }
            }
        }
    })
    if ($candidates.Count -ne 1) { throw 'Specify the Minecraft 26.2 instance with -ModsDirectory.' }
    $ModsDirectory = $candidates[0]
}
$modsPath = (Get-Item -LiteralPath $ModsDirectory).FullName
if ([IO.Path]::GetFileName($modsPath) -ne 'mods') { throw 'Expected the instance mods directory.' }
$modulePath = Join-Path (Split-Path $PSScriptRoot -Parent) 'ControlMe-Mod'
$settings = Get-Content -LiteralPath (Join-Path $modulePath 'gradle.properties') -Raw -Encoding utf8 | ConvertFrom-StringData
$filename = "{0}-{1}-{2}.jar" -f $settings.archives_base_name, $MinecraftVersion, $settings.mod_version
$source = Join-Path $modulePath "build/$MinecraftVersion/libs/$filename"
if ($MinecraftVersion -eq '26.2' -and !(Test-Path -LiteralPath $source -PathType Leaf)) {
    $filename = "{0}-{1}.jar" -f $settings.archives_base_name, $settings.mod_version
    $source = Join-Path $modulePath "build/libs/$filename"
}
$expected = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
$target = Join-Path $modsPath $filename
$installed = @(Get-ChildItem -LiteralPath $modsPath -File | Where-Object { $_.Name -match '^(ControlMe|minecraft-ai)-\d[\w.+-]*\.jar$' })
if ($installed.Count -eq 1 -and $installed[0].FullName -eq $target -and (Get-FileHash -LiteralPath $target).Hash -eq $expected) {
    Get-FileHash -LiteralPath $target
    return
}
$backupRoot = Join-Path (Split-Path $modsPath -Parent) 'ControlMe-backups'
$backup = [IO.Directory]::CreateDirectory((Join-Path $backupRoot ([guid]::NewGuid().ToString('N'))))
$staged = Join-Path $backup.FullName 'incoming.tmp'
[IO.File]::Copy($source, $staged)
if ((Get-FileHash -LiteralPath $staged).Hash -ne $expected) { throw 'Staged JAR hash mismatch.' }
$moved = @()
$published = $false
try {
    foreach ($item in $installed) {
        [IO.File]::Move($item.FullName, (Join-Path $backup.FullName $item.Name))
        $moved += $item
    }
    [IO.File]::Move($staged, $target)
    $published = $true
    $result = Get-FileHash -LiteralPath $target -Algorithm SHA256
    if ($result.Hash -ne $expected) { throw 'Installed JAR hash mismatch.' }
    $result
} catch {
    if ($published) { [IO.File]::Move($target, $staged) }
    foreach ($item in $moved) {
        [IO.File]::Move((Join-Path $backup.FullName $item.Name), $item.FullName)
    }
    throw
} finally {
    if ([IO.File]::Exists($staged)) { [IO.File]::Delete($staged) }
    if (!$moved.Count) { [IO.Directory]::Delete($backup.FullName) }
}

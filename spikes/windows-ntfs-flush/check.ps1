$ErrorActionPreference = 'Stop'

$src = @'
using System;
using System.Runtime.InteropServices;

public static class SpikeNative {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool GetVolumeInformationW(
        string lpRootPathName,
        System.Text.StringBuilder lpVolumeNameBuffer,
        uint nVolumeNameSize,
        out uint lpVolumeSerialNumber,
        out uint lpMaximumComponentLength,
        out uint lpFileSystemFlags,
        System.Text.StringBuilder lpFileSystemNameBuffer,
        uint nFileSystemNameSize);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool FlushFileBuffers(IntPtr hFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);
}
'@

Add-Type -TypeDefinition $src -Language CSharp

$result = [ordered]@{
    timestampUtc = (Get-Date).ToUniversalTime().ToString('o')
    psVersion = $PSVersionTable.PSVersion.ToString()
    os = [System.Environment]::OSVersion.VersionString
}

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
$result.user = $identity.Name
$result.isAdmin = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)

$base = Join-Path $env:RUNNER_TEMP ('penguin-ntfs-spike-' + [Guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($base) | Out-Null
$result.baseDir = $base
$root = [System.IO.Path]::GetPathRoot($base)

$volName = New-Object System.Text.StringBuilder 261
$fsName = New-Object System.Text.StringBuilder 261
[uint32]$serial = 0
[uint32]$maxComp = 0
[uint32]$fsFlags = 0
$volOk = [SpikeNative]::GetVolumeInformationW($root, $volName, [uint32]261, [ref]$serial, [ref]$maxComp, [ref]$fsFlags, $fsName, [uint32]261)
$volErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
$result.volume = [ordered]@{
    root = $root
    ok = [bool]$volOk
    fileSystem = $fsName.ToString()
    volumeName = $volName.ToString()
    serialHex = ('{0:X8}' -f $serial)
    flags = $fsFlags
    error = if ($volOk) { 0 } else { $volErr }
}

$GENERIC_WRITE = [uint32]0x40000000
$SHARE_ALL = [uint32]7
$OPEN_EXISTING = [uint32]3
$FLAGS = [uint32](0x02000000 -bor 0x00200000)
$inval = [IntPtr](-1)

$h = [SpikeNative]::CreateFileW($base, $GENERIC_WRITE, $SHARE_ALL, [IntPtr]::Zero, $OPEN_EXISTING, $FLAGS, [IntPtr]::Zero)
$openErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
$openOk = ($h -ne $inval -and $h -ne [IntPtr]::Zero)
$result.dirHandle = [ordered]@{
    api = 'CreateFileW'
    desiredAccess = 'GENERIC_WRITE'
    shareMode = 'READ|WRITE|DELETE'
    flags = 'FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT'
    openOk = [bool]$openOk
    lastError = if ($openOk) { 0 } else { $openErr }
}

if ($openOk) {
    $flushOk = [SpikeNative]::FlushFileBuffers($h)
    $flushErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    $result.dirFlush = [ordered]@{
        api = 'FlushFileBuffers'
        ok = [bool]$flushOk
        lastError = if ($flushOk) { 0 } else { $flushErr }
    }
    [void][SpikeNative]::CloseHandle($h)
} else {
    $result.dirFlush = [ordered]@{ api = 'FlushFileBuffers'; ok = $false; lastError = -1; note = 'skipped: directory handle open failed' }
}

$crud = [ordered]@{}
$file = Join-Path $base 'crud.txt'
$tmp = Join-Path $base 'crud.tmp'
try {
    [System.IO.File]::WriteAllText($file, 'hello NTFS', (New-Object System.Text.UTF8Encoding($false)))
    $afterCreate = [System.IO.File]::ReadAllText($file)
    $crud.create = [ordered]@{ ok = ($afterCreate -eq 'hello NTFS'); contentMatches = ($afterCreate -eq 'hello NTFS'); bytes = (Get-Item $file).Length }

    [System.IO.File]::WriteAllText($tmp, 'hello NTFS edited', (New-Object System.Text.UTF8Encoding($false)))
    [System.IO.File]::Delete($file)
    [System.IO.File]::Move($tmp, $file)
    $afterEdit = [System.IO.File]::ReadAllText($file)
    $crud.edit = [ordered]@{ ok = ($afterEdit -eq 'hello NTFS edited'); contentMatches = ($afterEdit -eq 'hello NTFS edited') }

    [System.IO.File]::Delete($file)
    $crud.delete = [ordered]@{ ok = (-not [System.IO.File]::Exists($file)); existsAfter = [System.IO.File]::Exists($file) }
} catch {
    $crud.exception = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}
$leftovers = @(Get-ChildItem -Force -Path $base | ForEach-Object { $_.Name })
$crud.leftoverFiles = $leftovers
$result.crud = $crud

$passed = [bool]($result.volume.ok -and ($result.volume.fileSystem -eq 'NTFS') -and $openOk -and $result.dirFlush.ok -and $crud.create.ok -and $crud.edit.ok -and $crud.delete.ok)
$result.passed = $passed

$json = $result | ConvertTo-Json -Depth 8
Write-Output ('SPIKE_JSON ' + ($json -replace "`r?`n", ' '))
if ($env:GITHUB_STEP_SUMMARY) {
    Write-Output ('## Windows NTFS FlushFileBuffers spike' + "`n") | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8
    Write-Output ('```json' + "`n" + $json + "`n" + '```') | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8
}

Remove-Item -Recurse -Force -Path $base -ErrorAction SilentlyContinue

if ($passed) { exit 0 } else { exit 2 }

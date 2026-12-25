param(
    [switch]$Child,
    [string]$ChildDir,
    [string]$ChildOut
)

if ($Child) {
    $ErrorActionPreference = 'Stop'
    $res = [ordered]@{
        timestampUtc = (Get-Date).ToUniversalTime().ToString('o')
        psVersion = $PSVersionTable.PSVersion.ToString()
        mode = 'child'
    }
    try {
        $tmp = Join-Path $ChildDir '.tmp'
        if (-not (Test-Path $tmp)) { New-Item -ItemType Directory -Force -Path $tmp | Out-Null }
        $env:TEMP = $tmp
        $env:TMP = $tmp

        $src = @"
using System;
using System.Runtime.InteropServices;

public static class SpikeNonAdminNative {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool FlushFileBuffers(IntPtr hFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool GetVolumeInformationW(string lpRootPathName, System.Text.StringBuilder lpVolumeNameBuffer, uint nVolumeNameSize, out uint lpVolumeSerialNumber, out uint lpMaximumComponentLength, out uint lpFileSystemFlags, System.Text.StringBuilder lpFileSystemNameBuffer, uint nFileSystemNameSize);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, int TokenInformationLength, out int ReturnLength);

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();

    public static int GetElevationType(out int err) {
        IntPtr tok;
        err = 0;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out tok)) { err = Marshal.GetLastWin32Error(); return -1; }
        try {
            IntPtr buf = Marshal.AllocHGlobal(4);
            try {
                int len;
                if (!GetTokenInformation(tok, 18, buf, 4, out len)) { err = Marshal.GetLastWin32Error(); return -1; }
                return Marshal.ReadInt32(buf);
            } finally { Marshal.FreeHGlobal(buf); }
        } finally { CloseHandle(tok); }
    }

    public static int IsElevated(out int err) {
        IntPtr tok;
        err = 0;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out tok)) { err = Marshal.GetLastWin32Error(); return -1; }
        try {
            IntPtr buf = Marshal.AllocHGlobal(4);
            try {
                int len;
                if (!GetTokenInformation(tok, 20, buf, 4, out len)) { err = Marshal.GetLastWin32Error(); return -1; }
                return Marshal.ReadInt32(buf);
            } finally { Marshal.FreeHGlobal(buf); }
        } finally { CloseHandle(tok); }
    }
}
"@
        Add-Type -TypeDefinition $src -Language CSharp

        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
        $adminSid = 'S-1-5-32-544'
        $sidInToken = $false
        foreach ($g in $identity.Groups) { if ($g.Value -eq $adminSid) { $sidInToken = $true } }
        $elevErr = 0
        $elevType = [SpikeNonAdminNative]::GetElevationType([ref]$elevErr)
        $isElevErr = 0
        $isElevated = [SpikeNonAdminNative]::IsElevated([ref]$isElevErr)

        $res.user = $identity.Name
        $res.userSid = $identity.User.Value
        $res.isAdmin = [bool]$principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
        $res.adminSidInToken = $sidInToken
        $res.tokenElevationType = $elevType
        $res.tokenElevationTypeError = $elevErr
        $res.tokenElevated = $isElevated
        $res.tokenElevatedError = $isElevErr
        $res.os = [System.Environment]::OSVersion.VersionString

        $root = [System.IO.Path]::GetPathRoot($ChildDir)
        $volName = New-Object System.Text.StringBuilder 261
        $fsName = New-Object System.Text.StringBuilder 261
        [uint32]$serial = 0
        [uint32]$maxComp = 0
        [uint32]$fsFlags = 0
        $volOk = [SpikeNonAdminNative]::GetVolumeInformationW($root, $volName, [uint32]261, [ref]$serial, [ref]$maxComp, [ref]$fsFlags, $fsName, [uint32]261)
        $volErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        $res.volume = [ordered]@{
            root = $root
            ok = [bool]$volOk
            fileSystem = $fsName.ToString()
            serialHex = ('{0:X8}' -f $serial)
            error = if ($volOk) { 0 } else { $volErr }
        }

        $GENERIC_WRITE = [uint32]0x40000000
        $SHARE_ALL = [uint32]7
        $OPEN_EXISTING = [uint32]3
        $FLAGS = [uint32](0x02000000 -bor 0x00200000)
        $inval = [IntPtr](-1)

        $h = [SpikeNonAdminNative]::CreateFileW($ChildDir, $GENERIC_WRITE, $SHARE_ALL, [IntPtr]::Zero, $OPEN_EXISTING, $FLAGS, [IntPtr]::Zero)
        $openErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        $openOk = ($h -ne $inval -and $h -ne [IntPtr]::Zero)
        $res.testDir = $ChildDir
        $res.dirHandle = [ordered]@{
            api = 'CreateFileW'
            desiredAccess = 'GENERIC_WRITE'
            shareMode = 'READ|WRITE|DELETE'
            flags = 'FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT'
            openOk = [bool]$openOk
            lastError = if ($openOk) { 0 } else { $openErr }
        }

        if ($openOk) {
            $flushOk = [SpikeNonAdminNative]::FlushFileBuffers($h)
            $flushErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
            $res.dirFlush = [ordered]@{
                api = 'FlushFileBuffers'
                ok = [bool]$flushOk
                lastError = if ($flushOk) { 0 } else { $flushErr }
            }
            [void][SpikeNonAdminNative]::CloseHandle($h)
        } else {
            $res.dirFlush = [ordered]@{ api = 'FlushFileBuffers'; ok = $false; lastError = -1; note = 'skipped: directory handle open failed' }
        }
        $res.ok = [bool]($res.volume.ok -and $openOk -and $res.dirFlush.ok)
    } catch {
        $res.ok = $false
        $res.exception = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
    }

    $json = $res | ConvertTo-Json -Depth 8
    try {
        [System.IO.File]::WriteAllText($ChildOut, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch {
        Write-Output ('CHILD_WRITE_FAILED ' + $_.Exception.Message)
    }
    Write-Output ('SPIKE_NONADMIN_CHILD_JSON ' + ($json -replace "`r?`n", ' '))
    if ($res.ok) { exit 0 } else { exit 2 }
}

$ErrorActionPreference = 'Stop'
$userName = 'pguinspike'
$stamp = [Guid]::NewGuid().ToString('N').Substring(0, 8)
$testDir = Join-Path $env:SystemDrive ("penguin-nonadmin-$stamp")
$resultFile = Join-Path $testDir 'probe-result.json'
$probeFile = Join-Path $testDir 'probe-nonadmin.ps1'
$profileDir = Join-Path $env:SystemDrive "Users\$userName"
$adminSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')

$summary = [ordered]@{
    timestampUtc = (Get-Date).ToUniversalTime().ToString('o')
    testUser = $userName
    testDir = $testDir
    runnerUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    steps = [ordered]@{}
}

try {
    $driveLetter = [System.IO.Path]::GetPathRoot($testDir).TrimEnd('\', ':')
    $summary.testDirRoot = [System.IO.Path]::GetPathRoot($testDir)
    $summary.volumeIsNtfs = [bool]((Get-Volume -DriveLetter $driveLetter).FileSystem -eq 'NTFS')
    $summary.steps.scriptPath = $PSCommandPath
    if (Get-LocalUser -Name $userName -ErrorAction SilentlyContinue) {
        Remove-LocalUser -Name $userName
    }
    New-Item -ItemType Directory -Path $testDir -Force | Out-Null
    Copy-Item -Path $PSCommandPath -Destination $probeFile -Force

    $password = 'Pg!' + [Guid]::NewGuid().ToString('N').Substring(0, 20) + 'a9'
    $secure = ConvertTo-SecureString $password -AsPlainText -Force
    New-LocalUser -Name $userName -Password $secure -PasswordNeverExpires -AccountNeverExpires -Description 'temporary spike test user' | Out-Null

    $localUser = Get-LocalUser -Name $userName
    $userSid = $localUser.SID
    $summary.userSid = $userSid.Value
    $summary.accountEnabled = [bool]$localUser.Enabled
    $adminMembers = @(Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { $_.SID.Value })
    $summary.userInAdministratorsGroup = ($adminMembers -contains $userSid.Value)
    $summary.steps.userCreated = $true

    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($userSid, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -Path $testDir -AclObject $acl
    $currentAcl = Get-Acl -Path $testDir
    $summary.testDirOwner = $currentAcl.Owner
    $summary.testDirProtected = [bool]$currentAcl.AreAccessRulesProtected
    $summary.testDirAcl = @($currentAcl.Access | ForEach-Object {
        [ordered]@{
            identity = $_.IdentityReference.Value
            rights = $_.FileSystemRights.ToString()
            type = $_.AccessControlType.ToString()
            inherited = [bool]$_.IsInherited
        }
    })
    $summary.steps.aclSet = $true

    $cred = New-Object System.Management.Automation.PSCredential($userName, $secure)
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $argLine = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probeFile`" -Child -ChildDir `"$testDir`" -ChildOut `"$resultFile`""
    $proc = Start-Process -FilePath $psExe -Credential $cred -LoadUserProfile -ArgumentList $argLine -PassThru -Wait -WindowStyle Hidden
    $summary.steps.childLaunched = $true
    $summary.childExitCode = $proc.ExitCode
} catch {
    $summary.error = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
} finally {
    try {
        if (Test-Path -Path $testDir) {
            $acl2 = Get-Acl -Path $testDir
            $adminRule = New-Object System.Security.AccessControl.FileSystemAccessRule($adminSid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
            $acl2.AddAccessRule($adminRule)
            Set-Acl -Path $testDir -AclObject $acl2
        }
    } catch {
        $summary.aclReadGrantError = $_.Exception.Message
    }

    if (Test-Path -Path $resultFile) {
        try {
            $summary.childResult = Get-Content -Raw -Path $resultFile | ConvertFrom-Json
        } catch {
            $summary.childResultParseError = $_.Exception.Message
        }
    } else {
        $summary.childResultMissing = $true
    }

    $cleanup = [ordered]@{}
    try {
        if (Test-Path -Path $testDir) { Remove-Item -Recurse -Force -Path $testDir -ErrorAction SilentlyContinue }
        if (Get-LocalUser -Name $userName -ErrorAction SilentlyContinue) { Remove-LocalUser -Name $userName -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 800
        if (Test-Path -Path $profileDir) { Remove-Item -Recurse -Force -Path $profileDir -ErrorAction SilentlyContinue }
    } catch {
        $cleanup.error = $_.Exception.Message
    }
    Start-Sleep -Milliseconds 300
    $cleanup.testDirRemoved = (-not (Test-Path -Path $testDir))
    $cleanup.userRemoved = (-not [bool](Get-LocalUser -Name $userName -ErrorAction SilentlyContinue))
    $cleanup.profileDirRemoved = (-not (Test-Path -Path $profileDir))
    $summary.cleanup = $cleanup
}

$childRes = $summary.childResult
$passed = $false
if ($null -ne $childRes) {
    $passed = [bool](
        ($summary.volumeIsNtfs -eq $true) -and
        ($summary.userInAdministratorsGroup -eq $false) -and
        ($childRes.isAdmin -eq $false) -and
        ($childRes.adminSidInToken -eq $false) -and
        ($childRes.tokenElevated -eq 0) -and
        ($childRes.volume.fileSystem -eq 'NTFS') -and
        ($childRes.dirHandle.openOk -eq $true) -and
        ($childRes.dirFlush.ok -eq $true) -and
        ($summary.cleanup.testDirRemoved -eq $true) -and
        ($summary.cleanup.userRemoved -eq $true)
    )
}
$summary.passed = $passed

$json = $summary | ConvertTo-Json -Depth 10
Write-Output ('SPIKE_NONADMIN_JSON ' + ($json -replace "`r?`n", ' '))
if ($env:GITHUB_STEP_SUMMARY) {
    Write-Output ('## Windows NTFS directory flush probe as non-admin user' + "`n") | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8
    Write-Output ('```json' + "`n" + $json + "`n" + '```') | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8
}
if ($passed) { exit 0 } else { exit 2 }

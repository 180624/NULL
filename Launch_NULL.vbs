' ============================================================
'  NULL launcher - opens the NULL desktop app (never a browser)
'  1. dist\NULL-win32-x64\NULL.exe if it's built (npm run build)
'  2. otherwise electron from node_modules (npm install), on this folder
'  the app itself starts and stops the local helper (null_helper.js).
'  your desktop and taskbar shortcuts open NULL.exe directly; this
'  script is the fallback for anything that still points here.
' ============================================================
Option Explicit

Dim sh, fso, base, exe, electron

Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

base = fso.GetParentFolderName(WScript.ScriptFullName)
exe = base & "\dist\NULL-win32-x64\NULL.exe"
electron = base & "\node_modules\electron\dist\electron.exe"

If fso.FileExists(exe) Then
  sh.CurrentDirectory = fso.GetParentFolderName(exe)
  sh.Run """" & exe & """", 1, False
ElseIf fso.FileExists(electron) Then
  sh.CurrentDirectory = base
  sh.Run """" & electron & """ """ & base & """", 1, False
Else
  MsgBox "NULL's desktop app isn't installed yet." & vbCrLf & vbCrLf & _
    "In " & base & " run:" & vbCrLf & "  npm install" & vbCrLf & "  node node_modules\electron\install.js" & vbCrLf & "  npm run build", _
    vbExclamation, "NULL"
End If

' ============================================================
'  NULL launcher - silent, no console windows
'  1. starts the local helper (null_helper.js, port 41932: obsidian vault,
'     chat archive) hidden in the background if it isn't already running
'  2. opens NULL.html in an edge --app window
' ============================================================
Option Explicit

Dim sh, fso, base, page, url, edge, node, i

Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

base = fso.GetParentFolderName(WScript.ScriptFullName)
page = base & "\NULL.html"
url  = "file:///" & Replace(Replace(page, "\", "/"), " ", "%20")

' ---- local helper -------------------------------------------
If Not BridgeUp() Then
  node = FindFirst(Array( _
    "E:\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
    sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe")))
  If node = "" Then node = "node.exe"   ' fall back to PATH
  sh.CurrentDirectory = base
  ' window style 0 = hidden, False = don't wait
  sh.Run """" & node & """ """ & base & "\null_helper.js""", 0, False
  ' the helper also writes bridge_token.js, which NULL.html loads: give it a moment
  For i = 1 To 15
    If BridgeUp() Then Exit For
    WScript.Sleep 200
  Next
End If

edge = ""
On Error Resume Next
edge = sh.RegRead("HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe\")
On Error GoTo 0
If edge = "" Or Not fso.FileExists(edge) Then
  edge = FindFirst(Array( _
    sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"), _
    sh.ExpandEnvironmentStrings("%ProgramFiles%\Microsoft\Edge\Application\msedge.exe")))
End If
If edge = "" Then edge = "msedge.exe"

sh.Run """" & edge & """ --app=""" & url & """", 1, False


' any http answer (even 401 without the token) means the helper is up
Function BridgeUp()
  Dim x
  BridgeUp = False
  On Error Resume Next
  Set x = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  x.setTimeouts 300, 300, 600, 600
  x.open "GET", "http://127.0.0.1:41932/status", False
  x.send
  If Err.Number = 0 Then
    If x.status > 0 Then BridgeUp = True
  End If
  Err.Clear
  On Error GoTo 0
End Function

Function FindFirst(paths)
  Dim p
  FindFirst = ""
  For Each p In paths
    If fso.FileExists(p) Then
      FindFirst = p
      Exit Function
    End If
  Next
End Function

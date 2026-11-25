' ============================================================
'  NULL launcher - silent, no console windows
'  1. starts the local helper (null_helper.js, port 41932) hidden in the
'     background if it isn't already running
'  2. opens NULL in an edge --app window. a helper from phase 6 on serves
'     NULL itself at http://127.0.0.1:41932/ (keys stay in .env there);
'     an older one gets the old file:// page as before
' ============================================================
Option Explicit

Dim sh, fso, base, page, url, edge, node, i

Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

base = fso.GetParentFolderName(WScript.ScriptFullName)
page = base & "\NULL.html"
url  = "file:///" & Replace(Replace(page, "\", "/"), " ", "%20")

' ---- local helper -------------------------------------------
' a helper left running from before an update doesn't know the newer routes (delete, icons...):
' if the one answering is older than this version, it is stopped and the current one starts.
Const NEED_HELPER = 7
If BridgeUp() Then
  If HelperVersion(HelperStatus()) < NEED_HELPER Then StopOldHelper
End If
If Not BridgeUp() Then
  node = FindFirst(Array( _
    "E:\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
    sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe")))
  If node = "" Then node = "node.exe"   ' fall back to PATH
  sh.CurrentDirectory = base
  ' window style 0 = hidden, False = don't wait
  sh.Run """" & node & """ """ & base & "\null_helper.js""", 0, False
  ' give it a moment to start listening
  For i = 1 To 30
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

' the helper serves NULL once the old file:// page has moved its data over (keys, chats, memories).
' until then the old page opens: it is the only one that can read that data, and it switches itself over.
Dim st
st = HelperStatus()
If HelperVersion(st) >= 6 And InStr(st, """migrated"":true") > 0 Then url = "http://127.0.0.1:41932/"
sh.Run """" & edge & """ --app=""" & url & """", 1, False


' stops NULL's own helper only: node processes started with null_helper.js
Sub StopOldHelper()
  Dim wmi, procs, p, n
  On Error Resume Next
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT * FROM Win32_Process WHERE Name = 'node.exe' AND CommandLine LIKE '%null_helper.js%'")
  For Each p In procs
    p.Terminate
  Next
  On Error GoTo 0
  For n = 1 To 25
    If Not BridgeUp() Then Exit For
    WScript.Sleep 200
  Next
End Sub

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

' the /status answer (public, no token needed), "" if there is none
Function HelperStatus()
  Dim x
  HelperStatus = ""
  On Error Resume Next
  Set x = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  x.setTimeouts 300, 300, 800, 800
  x.open "GET", "http://127.0.0.1:41932/status", False
  x.send
  If Err.Number = 0 And x.status = 200 Then HelperStatus = x.responseText
  Err.Clear
  On Error GoTo 0
End Function

' the helper's version in a /status answer, 0 if there is none
Function HelperVersion(text)
  Dim re, m
  HelperVersion = 0
  Set re = New RegExp
  re.Pattern = """version"":(\d+)"
  Set m = re.Execute(text)
  If m.Count > 0 Then HelperVersion = CInt(m(0).SubMatches(0))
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

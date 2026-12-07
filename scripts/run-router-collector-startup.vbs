Option Explicit

Dim shell, fileSystem, nodePath, collectorScript, command, exitCode
Set shell = CreateObject("WScript.Shell")
Set fileSystem = CreateObject("Scripting.FileSystemObject")

If WScript.Arguments.Count <> 2 Then
  WScript.Quit 2
End If

nodePath = WScript.Arguments(0)
collectorScript = WScript.Arguments(1)
shell.CurrentDirectory = fileSystem.GetParentFolderName(collectorScript)
command = """" & nodePath & """ """ & collectorScript & """"
exitCode = shell.Run(command, 0, True)
WScript.Quit exitCode

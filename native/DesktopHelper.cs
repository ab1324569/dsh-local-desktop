// dsh-local-desktop native helper for Windows.
// A small .NET Framework 4.x console executable. It works with Win32 desktop
// objects inside the current interactive window station (WinSta0): create a
// separate desktop, launch apps on it, switch to it briefly, capture screenshots,
// inject mouse/keyboard input, then switch back to the caller's desktop.
//
// Protocol: desktop-helper.exe <request.json>
//   request:  JSON object, fields documented in README.md
//   response: one JSON object written to stdout (UTF-8)
//
// This is window isolation, NOT a security boundary. No elevation, no drivers.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

static class DesktopHelper
{
    [DllImport("winmm.dll")]
    static extern uint timeBeginPeriod(uint uMilliseconds);
    [DllImport("winmm.dll")]
    static extern uint timeEndPeriod(uint uMilliseconds);

    // ---- Win32 constants -------------------------------------------------
    const uint DESKTOP_ALL_ACCESS = 0x000F01FF;
    const uint DESKTOP_READOBJECTS = 0x0001;
    const uint DESKTOP_ENUMERATE = 0x0040;
    const uint DESKTOP_SWITCHDESKTOP = 0x0100;
    const int UOI_NAME = 2;
    const int WM_CLOSE = 0x0010;
    const uint WM_MOUSEMOVE = 0x0200, WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202, WM_LBUTTONDBLCLK = 0x0203;
    const uint WM_RBUTTONDOWN = 0x0204, WM_RBUTTONUP = 0x0205, WM_RBUTTONDBLCLK = 0x0206;
    const uint WM_MBUTTONDOWN = 0x0207, WM_MBUTTONUP = 0x0208, WM_MBUTTONDBLCLK = 0x0209;
    const uint WM_MOUSEWHEEL = 0x020A, WM_CHAR = 0x0102, WM_KEYDOWN = 0x0100, WM_KEYUP = 0x0101;
    const uint WM_SYSCOMMAND = 0x0112, WM_COPY = 0x0301, WM_PASTE = 0x0302, WM_CUT = 0x0300, WM_UNDO = 0x0304;
    const uint EM_SETSEL = 0x00B1, SC_CLOSE = 0xF060;
    const int MK_LBUTTON = 0x0001, MK_RBUTTON = 0x0002, MK_SHIFT = 0x0004, MK_CONTROL = 0x0008, MK_MBUTTON = 0x0010;
    const uint CWP_SKIPINVISIBLE = 0x0001, CWP_SKIPDISABLED = 0x0002, CWP_SKIPTRANSPARENT = 0x0004;

    // ---- Win32 P/Invoke --------------------------------------------------
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string lpszDesktop, IntPtr lpszDevice, IntPtr pDevmode,
        int dwFlags, uint dwDesiredAccess, IntPtr lpsa);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenDesktopW(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SwitchDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo,
        int nLength, out int lpnLengthNeeded);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetThreadDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);
    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowTextLengthW(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint flags);

    [DllImport("user32.dll")]
    static extern int MapWindowPoints(IntPtr hWndFrom, IntPtr hWndTo, ref POINT lpPoints, uint cPoints);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam,
        uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string lpApplicationName, string lpCommandLine,
        IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles,
        uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetNamedSecurityInfoW(string pObjectName, uint ObjectType, uint SecurityInfo,
        out IntPtr ppsidOwner, out IntPtr ppsidGroup, out IntPtr ppDacl, out IntPtr ppSacl, out IntPtr ppSecurityDescriptor);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetAce(IntPtr pAcl, uint dwAceIndex, out IntPtr pAce);

    [DllImport("advapi32.dll")]
    static extern IntPtr GetSidSubAuthorityCount(IntPtr pSid);

    [DllImport("advapi32.dll")]
    static extern IntPtr GetSidSubAuthority(IntPtr pSid, uint nSubAuthority);

    [DllImport("advapi32.dll")]
    static extern bool IsValidSid(IntPtr pSid);

    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr hMem);

    [DllImport("user32.dll")]
    static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

    [DllImport("user32.dll")]
    static extern uint GetLastError();

    [DllImport("user32.dll")]
    static extern short VkKeyScanW(char ch);

    // ---- structs ---------------------------------------------------------
    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT
    {
        public int dx, dy;
        public uint mouseData, dwFlags, time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT
    {
        public ushort wVk, wScan;
        public uint dwFlags, time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct INPUT
    {
        [FieldOffset(0)] public int type;
        [FieldOffset(8)] public MOUSEINPUT mi;
        [FieldOffset(8)] public KEYBDINPUT ki;
    }

    // ---- JSON helpers ----------------------------------------------------
    static Dictionary<string, object> req;
    static JavaScriptSerializer serializer = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

    static string S(string key, string fallback)
    {
        object v;
        if (req != null && req.TryGetValue(key, out v) && v != null) return Convert.ToString(v, CultureInfo.InvariantCulture);
        return fallback;
    }

    static int I(string key, int fallback)
    {
        object v;
        if (req != null && req.TryGetValue(key, out v) && v != null)
        {
            try { return Convert.ToInt32(v, CultureInfo.InvariantCulture); } catch { }
        }
        return fallback;
    }

    static double D(string key, double fallback)
    {
        object v;
        if (req != null && req.TryGetValue(key, out v) && v != null)
        {
            try { return Convert.ToDouble(v, CultureInfo.InvariantCulture); } catch { }
        }
        return fallback;
    }

    static string S(Dictionary<string, object> d, string key, string fallback)
    {
        object v;
        if (d != null && d.TryGetValue(key, out v) && v != null) return Convert.ToString(v, CultureInfo.InvariantCulture);
        return fallback;
    }

    static int I(Dictionary<string, object> d, string key, int fallback)
    {
        object v;
        if (d != null && d.TryGetValue(key, out v) && v != null)
        {
            try { return Convert.ToInt32(v, CultureInfo.InvariantCulture); } catch { }
        }
        return fallback;
    }

    static double D(Dictionary<string, object> d, string key, double fallback)
    {
        object v;
        if (d != null && d.TryGetValue(key, out v) && v != null)
        {
            try { return Convert.ToDouble(v, CultureInfo.InvariantCulture); } catch { }
        }
        return fallback;
    }

    static string DesktopName { get { return S("desktop", "DSHDesktop-Main"); } }

    // ---- desktop helpers -------------------------------------------------
    static string InputDesktopName()
    {
        IntPtr h = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
        if (h == IntPtr.Zero) return "";
        try { return ObjectName(h); }
        finally { CloseDesktop(h); }
    }

    static string ObjectName(IntPtr h)
    {
        int need = 0;
        StringBuilder sb = new StringBuilder(512);
        if (GetUserObjectInformationW(h, UOI_NAME, sb, sb.Capacity * 2, out need)) return sb.ToString();
        return "";
    }

    static IntPtr OpenDesktop(string name, uint access)
    {
        return OpenDesktopW(name, 0, false, access);
    }

    static IntPtr EnsureDesktop(string name)
    {
        IntPtr h = OpenDesktop(name, DESKTOP_ALL_ACCESS);
        if (h != IntPtr.Zero) return h;
        h = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, DESKTOP_ALL_ACCESS, IntPtr.Zero);
        if (h == IntPtr.Zero)
            throw new Exception("CreateDesktopW(" + name + ") failed, Win32 error " + Marshal.GetLastWin32Error());
        return h;
    }

    static bool DesktopExists(string name)
    {
        IntPtr h = OpenDesktop(name, DESKTOP_READOBJECTS | DESKTOP_ENUMERATE | DESKTOP_SWITCHDESKTOP);
        if (h == IntPtr.Zero) return false;
        CloseDesktop(h);
        return true;
    }

    static void SwitchTo(IntPtr hDesk)
    {
        if (!SwitchDesktop(hDesk))
            throw new Exception("SwitchDesktop failed, Win32 error " + Marshal.GetLastWin32Error());
    }

    static void ReturnTo(string prevName, string ownName)
    {
        if (string.IsNullOrEmpty(prevName) || string.Equals(prevName, ownName, StringComparison.OrdinalIgnoreCase))
            prevName = "Default";
        IntPtr h = OpenDesktop(prevName, DESKTOP_SWITCHDESKTOP | DESKTOP_READOBJECTS);
        if (h == IntPtr.Zero) h = OpenDesktop("Default", DESKTOP_SWITCHDESKTOP | DESKTOP_READOBJECTS);
        if (h == IntPtr.Zero) return;
        try
        {
            if (!string.Equals(InputDesktopName(), prevName, StringComparison.OrdinalIgnoreCase))
            {
                try { SwitchDesktop(h); } catch { }
            }
            Thread.Sleep(140);
        }
        finally { CloseDesktop(h); }
    }

    // Run UI work on a short-lived thread attached to the target desktop.
    static T OnDesktop<T>(IntPtr hDesk, Func<T> work, int timeoutMs = 25000)
    {
        T result = default(T);
        Exception error = null;
        Thread t = new Thread(delegate()
        {
            try
            {
                if (!SetThreadDesktop(hDesk))
                    throw new Exception("SetThreadDesktop failed, Win32 error " + Marshal.GetLastWin32Error());
                result = work();
            }
            catch (Exception ex) { error = ex; }
        });
        t.IsBackground = true;
        t.Start();
        if (!t.Join(timeoutMs))
            throw new Exception("desktop operation timed out");
        if (error != null) throw new Exception(error.Message);
        return result;
    }

    // Bring input to our desktop for the duration of one action, and restore
    // the caller's desktop afterwards unless the sandbox was already active
    // (meaning the model explicitly entered sticky/exclusive mode via `enter`).
    static TResult WithDesktop<TResult>(string name, int delayMs, Func<IntPtr, TResult> work)
    {
        string prev = InputDesktopName();
        bool wasActive = string.Equals(prev, name, StringComparison.OrdinalIgnoreCase);
        IntPtr hDesk = EnsureDesktop(name);
        bool switched = false;
        try
        {
            if (!wasActive)
            {
                SwitchTo(hDesk);
                switched = true;
                if (delayMs > 0) Thread.Sleep(delayMs);
            }
            return work(hDesk);
        }
        finally
        {
            if (switched) ReturnTo(prev, name);
            CloseDesktop(hDesk);
        }
    }

    // ---- windows ---------------------------------------------------------
    static List<Dictionary<string, object>> WindowList(IntPtr hDesk, bool visibleOnly)
    {
        List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
        EnumWindowsProc proc = delegate(IntPtr hWnd, IntPtr lParam)
        {
            try
            {
                bool vis = IsWindowVisible(hWnd);
                if (visibleOnly && !vis) return true;
                int len = GetWindowTextLengthW(hWnd);
                if (len <= 0 && !vis) return true;
                StringBuilder sb = new StringBuilder(len + 2);
                GetWindowTextW(hWnd, sb, sb.Capacity);
                uint pid = 0;
                GetWindowThreadProcessId(hWnd, out pid);
                RECT r;
                GetWindowRect(hWnd, out r);
                Dictionary<string, object> w = new Dictionary<string, object>();
                w["hwnd"] = hWnd.ToInt64();
                w["pid"] = (int)pid;
                w["title"] = sb.ToString();
                w["visible"] = vis;
                w["x"] = r.Left; w["y"] = r.Top; w["width"] = r.Right - r.Left; w["height"] = r.Bottom - r.Top;
                list.Add(w);
            }
            catch { }
            return true;
        };
        EnumDesktopWindows(hDesk, proc, IntPtr.Zero);
        GC.KeepAlive(proc);
        return list;
    }

    static List<Dictionary<string, object>> ListForName(string name)
    {
        List<Dictionary<string, object>> result = new List<Dictionary<string, object>>();
        IntPtr h = OpenDesktop(name, DESKTOP_READOBJECTS | DESKTOP_ENUMERATE);
        if (h == IntPtr.Zero) return result;
        try { result = WindowList(h, true); }
        finally { CloseDesktop(h); }
        return result;
    }

    // ---- coordinate helpers ---------------------------------------------
    static Rectangle ScreenBounds()
    {
        return Screen.PrimaryScreen.Bounds;
    }

    static int PxX(double normalized, Rectangle b)
    {
        double n = Math.Max(0, Math.Min(1000, normalized));
        return b.Left + (int)Math.Round(n / 1000.0 * (b.Width - 1));
    }

    static int PxY(double normalized, Rectangle b)
    {
        double n = Math.Max(0, Math.Min(1000, normalized));
        return b.Top + (int)Math.Round(n / 1000.0 * (b.Height - 1));
    }

    // ---- mouse / keyboard -----------------------------------------------
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;

    static void MouseButton(string button, bool down)
    {
        uint flag;
        if (button == "right") flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        else if (button == "middle") flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        else flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        mouse_event(flag, 0, 0, 0, UIntPtr.Zero);
    }

    static void ClickAt(int x, int y, string button, int count)
    {
        if (!SetCursorPos(x, y)) throw new Exception("SetCursorPos failed, Win32 error " + Marshal.GetLastWin32Error());
        Thread.Sleep(60);
        for (int i = 0; i < Math.Max(1, count); i++)
        {
            MouseButton(button, true);
            Thread.Sleep(35);
            MouseButton(button, false);
            if (i + 1 < count) Thread.Sleep(70);
        }
    }

    static void SendUnicodeChar(char ch)
    {
        INPUT[] a = new INPUT[2];
        a[0].type = 1;
        a[0].ki.wScan = (ushort)ch;
        a[0].ki.dwFlags = KEYEVENTF_UNICODE;
        a[1] = a[0];
        a[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        uint sent = SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
        if (sent != 2) throw new Exception("SendInput(unicode) failed, Win32 error " + Marshal.GetLastWin32Error());
        Thread.Sleep(8);
    }

    static void KeyEvent(ushort vk, bool up)
    {
        INPUT[] a = new INPUT[1];
        a[0].type = 1;
        a[0].ki.wVk = vk;
        a[0].ki.wScan = (ushort)MapVirtualKeyW(vk, 0);
        a[0].ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
        uint sent = SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
        if (sent != 1) throw new Exception("SendInput(vk) failed, Win32 error " + Marshal.GetLastWin32Error());
        Thread.Sleep(12);
    }

    static ushort VkOf(string token)
    {
        string t = token.Trim().ToLowerInvariant();
        switch (t)
        {
            case "ctrl": case "control": return 0x11;
            case "alt": case "menu": return 0x12;
            case "shift": return 0x10;
            case "win": case "meta": case "lwin": case "rwin": return 0x5B;
            case "enter": case "return": return 0x0D;
            case "esc": case "escape": return 0x1B;
            case "tab": return 0x09;
            case "space": return 0x20;
            case "backspace": case "back": return 0x08;
            case "delete": case "del": return 0x2E;
            case "insert": case "ins": return 0x2D;
            case "home": return 0x24;
            case "end": return 0x23;
            case "pageup": case "pgup": return 0x21;
            case "pagedown": case "pgdn": return 0x22;
            case "up": return 0x26;
            case "down": return 0x28;
            case "left": return 0x25;
            case "right": return 0x27;
            case "capslock": return 0x14;
            case "printscreen": case "prtsc": return 0x2C;
            case "plus": return 0xBB;
            case "minus": return 0xBD;
            case "comma": return 0xBC;
            case "period": return 0xBE;
            case "slash": return 0xBF;
        }
        if (t.Length >= 2 && t[0] == 'f')
        {
            int n;
            if (int.TryParse(t.Substring(1), out n) && n >= 1 && n <= 24) return (ushort)(0x6F + n);
        }
        if (t.Length == 1)
        {
            char c = t[0];
            if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
            if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
            short vk = VkKeyScanW(c);
            if (vk != -1) return (ushort)(vk & 0xFF);
        }
        throw new Exception("未知按键: " + token);
    }

    static bool IsModifier(ushort vk)
    {
        return vk == 0x11 || vk == 0x12 || vk == 0x10 || vk == 0x5B;
    }

    static void SendCombo(string keys)
    {
        string[] raw = keys.Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
        if (raw.Length == 0) throw new Exception("keys 为空");
        List<ushort> vks = new List<ushort>();
        foreach (string t in raw) vks.Add(VkOf(t));
        // Modifiers first; other keys in order; release in reverse.
        List<ushort> mods = new List<ushort>();
        List<ushort> mains = new List<ushort>();
        foreach (ushort vk in vks) { if (IsModifier(vk)) mods.Add(vk); else mains.Add(vk); }
        foreach (ushort m in mods) KeyEvent(m, false);
        foreach (ushort k in mains)
        {
            KeyEvent(k, false);
            Thread.Sleep(25);
            KeyEvent(k, true);
        }
        for (int i = mods.Count - 1; i >= 0; i--) KeyEvent(mods[i], true);
    }

    // ---- state file: held keys + last focused window (background mode) ----
    static string HeldStatePath()
    {
        string p = S("stateFile", "");
        if (string.IsNullOrEmpty(p)) p = Path.Combine(Path.GetTempPath(), "dsh-local-desktop-state.json");
        return p;
    }

    static Dictionary<string, object> ReadStateRoot(string path)
    {
        try
        {
            if (!File.Exists(path)) return new Dictionary<string, object>();
            string txt = File.ReadAllText(path, Encoding.UTF8);
            if (string.IsNullOrEmpty(txt.Trim())) return new Dictionary<string, object>();
            Dictionary<string, object> parsed = serializer.Deserialize<Dictionary<string, object>>(txt);
            return parsed ?? new Dictionary<string, object>();
        }
        catch { return new Dictionary<string, object>(); }
    }

    static void WriteStateRoot(string path, Dictionary<string, object> root)
    {
        try
        {
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            File.WriteAllText(path, serializer.Serialize(root), new UTF8Encoding(false));
        }
        catch { }
    }

    static List<Dictionary<string, object>> HeldFromRoot(Dictionary<string, object> root)
    {
        List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
        try
        {
            object raw;
            if (root != null && root.TryGetValue("held", out raw) && raw != null && !(raw is string))
            {
                System.Collections.IEnumerable arr = raw as System.Collections.IEnumerable;
                if (arr != null)
                {
                    foreach (object o in arr)
                    {
                        Dictionary<string, object> item = o as Dictionary<string, object>;
                        if (item != null && item.ContainsKey("vk")) list.Add(item);
                    }
                }
            }
        }
        catch { }
        return list;
    }

    static List<Dictionary<string, object>> ReadHeld(string path)
    {
        return HeldFromRoot(ReadStateRoot(path));
    }

    static void WriteHeld(string path, List<Dictionary<string, object>> list)
    {
        Dictionary<string, object> root = ReadStateRoot(path);
        root["held"] = list;
        WriteStateRoot(path, root);
    }

    static IntPtr HwndFromObject(object v)
    {
        if (v == null) return IntPtr.Zero;
        try
        {
            long n = Convert.ToInt64(v, CultureInfo.InvariantCulture);
            return n == 0 ? IntPtr.Zero : new IntPtr(n);
        }
        catch { return IntPtr.Zero; }
    }

    static IntPtr ReadStateHwnd(string key)
    {
        Dictionary<string, object> root = ReadStateRoot(HeldStatePath());
        object v;
        if (root.TryGetValue(key, out v)) return HwndFromObject(v);
        return IntPtr.Zero;
    }

    static void SaveFocus(IntPtr top, IntPtr target)
    {
        string path = HeldStatePath();
        Dictionary<string, object> root = ReadStateRoot(path);
        root["topHwnd"] = top.ToInt64();
        root["focusHwnd"] = target.ToInt64();
        WriteStateRoot(path, root);
    }

    static string[] SplitKeys(string keys)
    {
        string[] raw = (keys ?? "").Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
        if (raw.Length == 0) throw new Exception("keys 为空");
        return raw;
    }

    static List<string> HeldNames(List<Dictionary<string, object>> held)
    {
        List<string> names = new List<string>();
        foreach (Dictionary<string, object> h in held) names.Add(S(h, "key", ""));
        return names;
    }

    static void HeldDown(IntPtr hDesk, string keys)
    {
        string path = HeldStatePath();
        List<Dictionary<string, object>> held = ReadHeld(path);
        foreach (string token in SplitKeys(keys))
        {
            ushort vk = VkOf(token);
            if (!IsModifier(vk)) PostKeyEventToFocus(hDesk, vk, false, false);
            bool exists = false;
            foreach (Dictionary<string, object> h in held)
            {
                if (I(h, "vk", -1) == (int)vk) { exists = true; break; }
            }
            if (!exists)
            {
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["key"] = token.Trim();
                item["vk"] = (int)vk;
                held.Add(item);
                WriteHeld(path, held);
            }
        }
    }

    static int HeldUp(IntPtr hDesk, string keys)
    {
        string path = HeldStatePath();
        List<Dictionary<string, object>> held = ReadHeld(path);
        string[] tokens = SplitKeys(keys);
        for (int i = tokens.Length - 1; i >= 0; i--)
        {
            ushort vk = VkOf(tokens[i]);
            if (!IsModifier(vk)) PostKeyEventToFocus(hDesk, vk, true, false);
            for (int j = held.Count - 1; j >= 0; j--)
            {
                if (I(held[j], "vk", -1) == (int)vk) held.RemoveAt(j);
            }
        }
        WriteHeld(path, held);
        return held.Count;
    }

    static int ReleaseAllHeld()
    {
        string path = HeldStatePath();
        List<Dictionary<string, object>> held = ReadHeld(path);
        int n = held.Count;
        if (n == 0) return 0;
        held.Clear();
        WriteHeld(path, held);
        return n;
    }

    // ---- clipboard (STA thread + retry; shared across desktops in WinSta0) ----
    static string ClipGetTextOnce(int tries)
    {
        string result = "";
        Exception last = null;
        bool ok = false;
        Thread t = new Thread(delegate()
        {
            for (int i = 0; i < tries; i++)
            {
                try
                {
                    result = Clipboard.ContainsText(TextDataFormat.UnicodeText)
                        ? Clipboard.GetText(TextDataFormat.UnicodeText)
                        : "";
                    ok = true;
                    return;
                }
                catch (Exception ex) { last = ex; Thread.Sleep(80); }
            }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.IsBackground = true;
        t.Start();
        if (!t.Join(4000)) throw new Exception("读取剪贴板超时");
        if (!ok) throw new Exception("读取剪贴板失败: " + (last != null ? last.Message : "busy"));
        return result ?? "";
    }

    static string ClipGetText() { return ClipGetTextOnce(8); }

    static string TryClipGetText()
    {
        try { return ClipGetTextOnce(2); } catch { return ""; }
    }

    static void ClipSetText(string text)
    {
        Exception last = null;
        bool ok = false;
        Thread t = new Thread(delegate()
        {
            for (int i = 0; i < 8; i++)
            {
                try
                {
                    Clipboard.SetDataObject(text ?? "", true, 5, 80);
                    ok = true;
                    return;
                }
                catch (Exception ex) { last = ex; Thread.Sleep(80); }
            }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.IsBackground = true;
        t.Start();
        if (!t.Join(5000)) throw new Exception("写入剪贴板超时");
        if (!ok) throw new Exception("写入剪贴板失败: " + (last != null ? last.Message : "busy"));
    }

    // ---- background input / window helpers (no desktop switch) ------------
    static IntPtr MakeLParam(int x, int y)
    {
        return new IntPtr(unchecked(((y & 0xFFFF) << 16) | (x & 0xFFFF)));
    }

    static POINT ToClientPoint(IntPtr hWnd, int screenX, int screenY)
    {
        POINT p = new POINT();
        p.X = screenX; p.Y = screenY;
        MapWindowPoints(IntPtr.Zero, hWnd, ref p, 1);
        return p;
    }

    static string ClassNameOf(IntPtr hWnd)
    {
        try
        {
            StringBuilder sb = new StringBuilder(256);
            GetClassNameW(hWnd, sb, 256);
            return sb.ToString();
        }
        catch { return ""; }
    }

    static IntPtr TopVisibleWindow(IntPtr hDesk)
    {
        List<Dictionary<string, object>> wins = WindowList(hDesk, true);
        IntPtr first = IntPtr.Zero;
        foreach (Dictionary<string, object> w in wins)
        {
            IntPtr hwnd = new IntPtr(Convert.ToInt64(w["hwnd"]));
            if (IsIconic(hwnd)) continue;
            if (first == IntPtr.Zero) first = hwnd;
            string title = Convert.ToString(w["title"] ?? "");
            if (!string.IsNullOrEmpty(title)) return hwnd;
        }
        return first;
    }

    static IntPtr TopWindowAt(IntPtr hDesk, int sx, int sy)
    {
        List<Dictionary<string, object>> wins = WindowList(hDesk, true);
        foreach (Dictionary<string, object> w in wins)
        {
            IntPtr hwnd = new IntPtr(Convert.ToInt64(w["hwnd"]));
            if (IsIconic(hwnd)) continue;
            int x = Convert.ToInt32(w["x"]), y = Convert.ToInt32(w["y"]);
            int ww = Convert.ToInt32(w["width"]), hh = Convert.ToInt32(w["height"]);
            if (ww <= 0 || hh <= 0) continue;
            RECT r; GetWindowRect(hwnd, out r);
            if (sx >= r.Left && sx < r.Right && sy >= r.Top && sy < r.Bottom) return hwnd;
        }
        return IntPtr.Zero;
    }

    static IntPtr DeepTargetAt(IntPtr top, int sx, int sy)
    {
        IntPtr cur = top;
        for (int depth = 0; depth < 16 && cur != IntPtr.Zero; depth++)
        {
            POINT rel = ToClientPoint(cur, sx, sy);
            IntPtr child = ChildWindowFromPointEx(cur, rel, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT);
            if (child == IntPtr.Zero || child == cur) break;
            cur = child;
        }
        return cur;
    }

    static IntPtr FindTargetAt(IntPtr hDesk, int sx, int sy, out IntPtr top)
    {
        top = TopWindowAt(hDesk, sx, sy);
        if (top == IntPtr.Zero) return IntPtr.Zero;
        return DeepTargetAt(top, sx, sy);
    }

    static bool focusWarmed = false;

    static IntPtr GetFocusTarget(IntPtr hDesk)
    {
        // Note: on a non-input desktop, IsWindow() on child windows can report
        // false across process boundaries; trust our saved click target first
        // and let PostMessageW fall back when the handle is really gone.
        // Warm up this process' view of the hidden desktop. Empirically the
        // very first cross-desktop PostMessageW/SendMessageTimeoutW to a child
        // window can fail with ERROR_INVALID_WINDOW_HANDLE (1400) until the
        // desktop has been enumerated once; enumerating here avoids losing
        // the first typed character after a click.
        if (!focusWarmed)
        {
            try { WindowList(hDesk, false); } catch { }
            focusWarmed = true;
        }
        IntPtr saved = ReadStateHwnd("focusHwnd");
        if (saved != IntPtr.Zero) return saved;
        IntPtr topSaved = ReadStateHwnd("topHwnd");
        if (topSaved != IntPtr.Zero) return topSaved;
        return TopVisibleWindow(hDesk);
    }

    static int HeldMouseFlags()
    {
        int flags = 0;
        foreach (Dictionary<string, object> h in ReadHeld(HeldStatePath()))
        {
            int vk = I(h, "vk", 0);
            if (vk == 0x10) flags |= MK_SHIFT;
            else if (vk == 0x11) flags |= MK_CONTROL;
        }
        return flags;
    }

    static void PostMouseButtonMessages(IntPtr target, int cx, int cy, string button, int count)
    {
        uint down, up, dbl;
        int mk;
        string b = (button ?? "left").Trim().ToLowerInvariant();
        if (b == "right") { down = WM_RBUTTONDOWN; up = WM_RBUTTONUP; dbl = WM_RBUTTONDBLCLK; mk = MK_RBUTTON; }
        else if (b == "middle") { down = WM_MBUTTONDOWN; up = WM_MBUTTONUP; dbl = WM_MBUTTONDBLCLK; mk = MK_MBUTTON; }
        else { down = WM_LBUTTONDOWN; up = WM_LBUTTONUP; dbl = WM_LBUTTONDBLCLK; mk = MK_LBUTTON; }
        int mods = HeldMouseFlags();
        IntPtr lp = MakeLParam(cx, cy);
        bool fast = I("fast", 0) != 0;
        int pre = fast ? 2 : 25;
        int hold = fast ? 3 : 25;
        int multi = fast ? 12 : 55;
        PostMessageW(target, WM_MOUSEMOVE, (IntPtr)mods, lp);
        if (pre > 0) Thread.Sleep(pre);
        for (int i = 0; i < count; i++)
        {
            PostMessageW(target, i == 0 ? down : dbl, (IntPtr)(mods | mk), lp);
            if (hold > 0) Thread.Sleep(hold);
            PostMessageW(target, up, (IntPtr)mods, lp);
            if (i + 1 < count) Thread.Sleep(multi);
        }
    }

    static IntPtr KeyLParam(ushort vk, bool up)
    {
        uint scan = MapVirtualKeyW(vk, 0) & 0xFF;
        long lp = 1L | (scan << 16);
        if (up) lp |= 0xC0000000L;
        return new IntPtr(unchecked((int)lp));
    }

    static void SendMessageTimed(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint timeoutMs)
    {
        IntPtr res;
        SendMessageTimeoutW(hWnd, msg, wParam, lParam, 2 /* SMTO_ABORTIFHUNG */, timeoutMs, out res);
    }

    static void PostKeyEventToFocus(IntPtr hDesk, ushort vk, bool up, bool alsoChar)
    {
        IntPtr target = GetFocusTarget(hDesk);
        if (target == IntPtr.Zero) return;
        PostMessageW(target, up ? WM_KEYUP : WM_KEYDOWN, (IntPtr)vk, KeyLParam(vk, up));
        if (!up && alsoChar && (vk == 0x0D || vk == 0x20 || vk == 0x09))
            PostMessageW(target, WM_CHAR, (IntPtr)vk, (IntPtr)1);
    }

    static void DoClick(IntPtr hDesk, Dictionary<string, object> d)
    {
        double nx = D(d, "x", -1), ny = D(d, "y", -1);
        if (nx < 0 || nx > 1000 || ny < 0 || ny > 1000) throw new Exception("x/y 须为 0-1000 的归一化坐标");
        string button = S(d, "button", "left");
        int count = Math.Max(1, Math.Min(3, I(d, "count", 1)));
        Rectangle b = ScreenBounds();
        int sx = PxX(nx, b), sy = PxY(ny, b);
        IntPtr top;
        IntPtr target = FindTargetAt(hDesk, sx, sy, out top);
        if (target == IntPtr.Zero) throw new Exception("该坐标处没有可见窗口（后台模式下无法点击桌面空白）");
        POINT cp = ToClientPoint(target, sx, sy);
        PostMouseButtonMessages(target, cp.X, cp.Y, button, count);
        SaveFocus(top, target);
        Thread.Sleep(I("fast", 0) != 0 ? 8 : 70);
    }

    static void DoMove(IntPtr hDesk, Dictionary<string, object> d)
    {
        double nx = D(d, "x", -1), ny = D(d, "y", -1);
        if (nx < 0 || nx > 1000 || ny < 0 || ny > 1000) throw new Exception("x/y 须为 0-1000 的归一化坐标");
        Rectangle b = ScreenBounds();
        int sx = PxX(nx, b), sy = PxY(ny, b);
        IntPtr top;
        IntPtr target = FindTargetAt(hDesk, sx, sy, out top);
        if (target == IntPtr.Zero) return;
        POINT cp = ToClientPoint(target, sx, sy);
        PostMessageW(target, WM_MOUSEMOVE, (IntPtr)HeldMouseFlags(), MakeLParam(cp.X, cp.Y));
        Thread.Sleep(I("fast", 0) != 0 ? 3 : 35);
    }

    static void DoDrag(IntPtr hDesk, Dictionary<string, object> d)
    {
        double fx = D(d, "fromX", -1), fy = D(d, "fromY", -1), tx = D(d, "toX", -1), ty = D(d, "toY", -1);
        if (fx < 0 || fx > 1000 || fy < 0 || fy > 1000 || tx < 0 || tx > 1000 || ty < 0 || ty > 1000)
            throw new Exception("拖拽坐标须为 0-1000");
        string button = (S(d, "button", "left")).Trim().ToLowerInvariant();
        int duration = Math.Max(50, Math.Min(10000, I(d, "durationMs", 500)));
        Rectangle b = ScreenBounds();
        int x0 = PxX(fx, b), y0 = PxY(fy, b), x1 = PxX(tx, b), y1 = PxY(ty, b);
        IntPtr top;
        IntPtr target = FindTargetAt(hDesk, x0, y0, out top);
        if (target == IntPtr.Zero) throw new Exception("拖拽起点没有可见窗口");
        uint down, up; int mk;
        if (button == "right") { down = WM_RBUTTONDOWN; up = WM_RBUTTONUP; mk = MK_RBUTTON; }
        else if (button == "middle") { down = WM_MBUTTONDOWN; up = WM_MBUTTONUP; mk = MK_MBUTTON; }
        else { down = WM_LBUTTONDOWN; up = WM_LBUTTONUP; mk = MK_LBUTTON; }
        int mods = HeldMouseFlags();
        bool fast = I("fast", 0) != 0;
        POINT cp0 = ToClientPoint(target, x0, y0);
        IntPtr lp0 = MakeLParam(cp0.X, cp0.Y);
        PostMessageW(target, WM_MOUSEMOVE, (IntPtr)mods, lp0);
        Thread.Sleep(fast ? 3 : 30);
        PostMessageW(target, down, (IntPtr)(mods | mk), lp0);
        try
        {
            int steps = fast ? 6 : 16;
            for (int i = 1; i <= steps; i++)
            {
                double u = (double)i / steps;
                int sx = (int)Math.Round(x0 + (x1 - x0) * u);
                int sy = (int)Math.Round(y0 + (y1 - y0) * u);
                POINT cp = ToClientPoint(target, sx, sy);
                PostMessageW(target, WM_MOUSEMOVE, (IntPtr)(mods | mk), MakeLParam(cp.X, cp.Y));
                Thread.Sleep(Math.Max(fast ? 2 : 8, duration / steps));
            }
            Thread.Sleep(fast ? 4 : 60);
        }
        finally
        {
            POINT cpe = ToClientPoint(target, x1, y1);
            PostMessageW(target, up, (IntPtr)mods, MakeLParam(cpe.X, cpe.Y));
            SaveFocus(top, target);
            Thread.Sleep(fast ? 8 : 50);
        }
    }

    static void DoScroll(IntPtr hDesk, Dictionary<string, object> d)
    {
        int delta = I(d, "delta", 0);
        if (delta == 0) throw new Exception("delta 不能为 0");
        delta = Math.Max(-20, Math.Min(20, delta));
        double nx = D(d, "x", -1), ny = D(d, "y", -1);
        Rectangle b = ScreenBounds();
        IntPtr target;
        int sx, sy;
        bool hasPoint = nx >= 0 && nx <= 1000 && ny >= 0 && ny <= 1000;
        if (hasPoint)
        {
            sx = PxX(nx, b); sy = PxY(ny, b);
            IntPtr top;
            target = FindTargetAt(hDesk, sx, sy, out top);
            if (target == IntPtr.Zero)
            {
                target = GetFocusTarget(hDesk);
                if (target == IntPtr.Zero) throw new Exception("滚动位置没有可见窗口");
            }
        }
        else
        {
            target = GetFocusTarget(hDesk);
            if (target == IntPtr.Zero) throw new Exception("没有可见窗口");
            sx = b.Left + b.Width / 2; sy = b.Top + b.Height / 2;
        }
        IntPtr wp = new IntPtr(unchecked((delta * 120) << 16));
        PostMessageW(target, WM_MOUSEWHEEL, wp, MakeLParam(sx, sy));
        Thread.Sleep(I("fast", 0) != 0 ? 8 : 60);
    }

    static void DoType(IntPtr hDesk, Dictionary<string, object> d)
    {
        string text = S(d, "text", "");
        if (text.Length == 0) return;
        IntPtr target = GetFocusTarget(hDesk);
        if (target == IntPtr.Zero) throw new Exception("没有可输入的目标窗口（先启动应用或点击输入框）");
        bool fast = I("fast", 0) != 0;
        foreach (char ch in text)
        {
            if (ch == '\r') continue;
            char send = ch;
            if (ch == '\n') send = (char)13;
            bool posted = PostMessageW(target, WM_CHAR, (IntPtr)send, (IntPtr)1);
            if (!posted)
            {
                Thread.Sleep(12);
                posted = PostMessageW(target, WM_CHAR, (IntPtr)send, (IntPtr)1);
            }
            if (!posted)
            {
                // Saved handle may be stale (target window was closed/recreated):
                // fall back to the top visible window and stick with it.
                IntPtr fb = TopVisibleWindow(hDesk);
                if (fb != IntPtr.Zero && fb != target)
                {
                    target = fb;
                    PostMessageW(target, WM_CHAR, (IntPtr)send, (IntPtr)1);
                }
            }
            Thread.Sleep(fast ? 1 : 8);
        }
        Thread.Sleep(fast ? 5 : 60);
    }

    static void DoKey(IntPtr hDesk, Dictionary<string, object> d)
    {
        string keys = S(d, "keys", "");
        if (keys.Trim().Length == 0) throw new Exception("keys 不能为空");
        bool fast = I("fast", 0) != 0;
        string[] raw = SplitKeys(keys);
        if (raw.Length == 2)
        {
            string a = raw[0].Trim().ToLowerInvariant();
            string b = raw[1].Trim().ToLowerInvariant();
            if (a == "ctrl" || a == "control")
            {
                IntPtr ft = GetFocusTarget(hDesk);
                if (b == "c" || b == "v" || b == "x" || b == "z" || b == "a")
                {
                    if (ft == IntPtr.Zero) throw new Exception("没有可操作的目标窗口");
                    if (b == "c") { SendMessageTimed(ft, WM_COPY, IntPtr.Zero, IntPtr.Zero, 1200); Thread.Sleep(fast ? 12 : 120); return; }
                    if (b == "v") { SendMessageTimed(ft, WM_PASTE, IntPtr.Zero, IntPtr.Zero, 1200); Thread.Sleep(fast ? 12 : 120); return; }
                    if (b == "x") { SendMessageTimed(ft, WM_CUT, IntPtr.Zero, IntPtr.Zero, 1200); Thread.Sleep(fast ? 12 : 120); return; }
                    if (b == "z") { SendMessageTimed(ft, WM_UNDO, IntPtr.Zero, IntPtr.Zero, 1200); Thread.Sleep(fast ? 12 : 120); return; }
                    string cls = ClassNameOf(ft).ToLowerInvariant();
                    if (cls.Contains("edit")) { SendMessageTimed(ft, EM_SETSEL, IntPtr.Zero, new IntPtr(-1), 1200); Thread.Sleep(fast ? 8 : 80); return; }
                }
            }
            if ((a == "alt" || a == "menu") && b == "f4")
            {
                IntPtr top = ReadStateHwnd("topHwnd");
                if (top == IntPtr.Zero || !IsWindow(top)) top = TopVisibleWindow(hDesk);
                if (top == IntPtr.Zero) throw new Exception("没有可关闭的窗口");
                PostMessageW(top, WM_SYSCOMMAND, (IntPtr)SC_CLOSE, IntPtr.Zero);
                Thread.Sleep(fast ? 15 : 160);
                return;
            }
        }

        IntPtr focus = GetFocusTarget(hDesk);
        if (focus == IntPtr.Zero) throw new Exception("没有可操作的目标窗口");
        List<ushort> vks = new List<ushort>();
        foreach (string t in raw) vks.Add(VkOf(t));
        List<ushort> mods = new List<ushort>();
        List<ushort> mains = new List<ushort>();
        foreach (ushort vk in vks) { if (IsModifier(vk)) mods.Add(vk); else mains.Add(vk); }
        bool hasCtrlAlt = false;
        foreach (ushort m in mods) { if (m == 0x11 || m == 0x12 || m == 0x5B) hasCtrlAlt = true; }
        foreach (ushort m in mods)
        {
            PostMessageW(focus, WM_KEYDOWN, (IntPtr)m, KeyLParam(m, false));
            Thread.Sleep(fast ? 1 : 12);
        }
        foreach (ushort k in mains)
        {
            PostMessageW(focus, WM_KEYDOWN, (IntPtr)k, KeyLParam(k, false));
            Thread.Sleep(fast ? 2 : 20);
            if (mains.Count == 1 && !hasCtrlAlt)
            {
                string tok = raw[raw.Length - 1].Trim();
                if (k == 0x0D) PostMessageW(focus, WM_CHAR, (IntPtr)13, (IntPtr)1);
                else if (k == 0x20) PostMessageW(focus, WM_CHAR, (IntPtr)32, (IntPtr)1);
                else if (k == 0x09) PostMessageW(focus, WM_CHAR, (IntPtr)9, (IntPtr)1);
                else if (tok.Length == 1)
                {
                    char ch = tok[0];
                    bool shift = false;
                    foreach (ushort m in mods) if (m == 0x10) shift = true;
                    if (shift) ch = char.ToUpperInvariant(ch);
                    PostMessageW(focus, WM_CHAR, (IntPtr)ch, (IntPtr)1);
                }
            }
            Thread.Sleep(fast ? 1 : 15);
            PostMessageW(focus, WM_KEYUP, (IntPtr)k, KeyLParam(k, true));
            Thread.Sleep(fast ? 2 : 20);
        }
        for (int i = mods.Count - 1; i >= 0; i--)
        {
            PostMessageW(focus, WM_KEYUP, (IntPtr)mods[i], KeyLParam(mods[i], true));
            Thread.Sleep(fast ? 1 : 10);
        }
        Thread.Sleep(fast ? 5 : 50);
    }

    static void DoCopySelection(IntPtr hDesk, out bool changed, out string text)
    {
        changed = false;
        text = TryClipGetText();
        string before = text;
        IntPtr target = GetFocusTarget(hDesk);
        if (target != IntPtr.Zero) SendMessageTimed(target, WM_COPY, IntPtr.Zero, IntPtr.Zero, 1200);
        Stopwatch sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < 1100)
        {
            Thread.Sleep(90);
            string cur = TryClipGetText();
            if (cur != before) { text = cur; changed = true; return; }
        }
        Thread.Sleep(120);
        string cur2 = TryClipGetText();
        if (cur2 != before) { text = cur2; changed = true; }
    }

    static Dictionary<string, object> CaptureBackgroundTo(IntPtr hDesk, string outPath)
    {
        return CaptureBackgroundToEx(hDesk, outPath, "png", 85, 1.0, true, 2);
    }

    // format: "png" (lossless, default) or "jpeg" (fast path for high-FPS preview).
    // scale: output canvas scale, 0.2..1.0; screenshots stay 1.0.
    static Dictionary<string, object> CaptureBackgroundToEx(IntPtr hDesk, string outPath, string format, int jpegQuality, double scale, bool watermark, int firstFlag = 2)
    {
        string stage = "bounds";
        Rectangle b = new Rectangle(0, 0, 1, 1);
        int drawn = 0;
        scale = Math.Max(0.2, Math.Min(1.0, scale));
        format = (format ?? "png").Trim().ToLowerInvariant();
        if (format == "jpg") format = "jpeg";
        jpegQuality = Math.Max(10, Math.Min(100, jpegQuality));
        int cw = Math.Max(1, (int)Math.Round(b.Width * scale));
        int ch = Math.Max(1, (int)Math.Round(b.Height * scale));
        try
        {
            string dir = Path.GetDirectoryName(outPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            b = ScreenBounds();
            cw = Math.Max(1, (int)Math.Round(b.Width * scale));
            ch = Math.Max(1, (int)Math.Round(b.Height * scale));
            stage = "compose";
            List<Dictionary<string, object>> wins = WindowList(hDesk, true);
            using (Bitmap bmp = new Bitmap(cw, ch, PixelFormat.Format24bppRgb))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    if (scale < 1.0)
                    {
                        g.InterpolationMode = InterpolationMode.Bilinear;
                        g.PixelOffsetMode = PixelOffsetMode.Half;
                        g.CompositingQuality = CompositingQuality.HighSpeed;
                    }
                    using (LinearGradientBrush bg = new LinearGradientBrush(
                        new Rectangle(0, 0, cw, ch),
                        Color.FromArgb(28, 32, 48), Color.FromArgb(11, 13, 22), 90f))
                    {
                        g.FillRectangle(bg, 0, 0, cw, ch);
                    }
                    // WindowList is top -> bottom in z-order; draw bottom -> top.
                    // Optimization: if the topmost real window covers the whole
                    // screen (maximized browser/Word/Blender), lower windows are
                    // completely hidden; skip them so only one PrintWindow runs.
                    int bottomIndex = wins.Count - 1;
                    for (int k = 0; k < wins.Count; k++)
                    {
                        Dictionary<string, object> kw = wins[k];
                        int kx = Convert.ToInt32(kw["x"]), ky = Convert.ToInt32(kw["y"]);
                        int kw2 = Convert.ToInt32(kw["width"]), kh2 = Convert.ToInt32(kw["height"]);
                        string kt = Convert.ToString(kw["title"] ?? "");
                        if (kw2 <= 0 || kh2 <= 0 || kw2 > 8000 || kh2 > 8000) continue;
                        if (string.IsNullOrEmpty(kt) && kw2 <= 120 && kh2 <= 120) continue;
                        if (kx <= b.Left && ky <= b.Top && kx + kw2 >= b.Right && ky + kh2 >= b.Bottom)
                        {
                            bottomIndex = k;
                            break;
                        }
                    }
                    for (int i = bottomIndex; i >= 0; i--)
                    {
                        Dictionary<string, object> w = wins[i];
                        IntPtr hwnd = new IntPtr(Convert.ToInt64(w["hwnd"]));
                        if (IsIconic(hwnd)) continue;
                        int x = Convert.ToInt32(w["x"]), y = Convert.ToInt32(w["y"]);
                        int ww = Convert.ToInt32(w["width"]), hh = Convert.ToInt32(w["height"]);
                        string wtitle = Convert.ToString(w["title"] ?? "");
                        if (ww <= 0 || hh <= 0 || ww > 8000 || hh > 8000) continue;
                        if (string.IsNullOrEmpty(wtitle) && ww <= 120 && hh <= 120) continue;
                        if (x >= b.Right || y >= b.Bottom || x + ww <= b.Left || y + hh <= b.Top) continue;
                        try
                        {
                            bool ok = false;
                            using (Bitmap wb = new Bitmap(ww, hh, PixelFormat.Format24bppRgb))
                            {
                                using (Graphics wg = Graphics.FromImage(wb))
                                {
                                    IntPtr hdc = wg.GetHdc();
                                    try { ok = PrintWindow(hwnd, hdc, (uint)firstFlag); }
                                    finally { wg.ReleaseHdc(hdc); }
                                }
                                if (!ok && firstFlag != 0)
                                {
                                    using (Graphics wg2 = Graphics.FromImage(wb))
                                    {
                                        IntPtr hdc2 = wg2.GetHdc();
                                        try { ok = PrintWindow(hwnd, hdc2, 0); }
                                        finally { wg2.ReleaseHdc(hdc2); }
                                    }
                                }
                                if (ok)
                                {
                                    Rectangle dst = scale == 1.0
                                        ? new Rectangle(x - b.Left, y - b.Top, ww, hh)
                                        : new Rectangle((int)Math.Round((x - b.Left) * scale), (int)Math.Round((y - b.Top) * scale),
                                            (int)Math.Round(ww * scale), (int)Math.Round(hh * scale));
                                    g.DrawImage(wb, dst, 0, 0, ww, hh, GraphicsUnit.Pixel);
                                    drawn++;
                                }
                            }
                        }
                        catch { }
                    }
                    if (watermark)
                    {
                        try
                        {
                            using (Font f = new Font("Microsoft YaHei UI", Math.Max(9f, 13f * (float)scale), FontStyle.Regular, GraphicsUnit.Pixel))
                            using (SolidBrush br = new SolidBrush(Color.FromArgb(110, 170, 186, 220)))
                            {
                                g.DrawString("虚拟桌面 · 后台运行（不切屏）", f, br, 16f * (float)scale, ch - 30f * (float)scale);
                            }
                        }
                        catch { }
                    }
                }
                stage = "save";
                using (MemoryStream ms = new MemoryStream())
                {
                    if (format == "jpeg")
                    {
                        ImageCodecInfo enc = null;
                        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
                        {
                            if (c.MimeType == "image/jpeg") { enc = c; break; }
                        }
                        if (enc != null)
                        {
                            using (EncoderParameters ep = new EncoderParameters(1))
                            {
                                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)jpegQuality);
                                bmp.Save(ms, enc, ep);
                            }
                        }
                        else bmp.Save(ms, ImageFormat.Jpeg);
                    }
                    else bmp.Save(ms, ImageFormat.Png);
                    File.WriteAllBytes(outPath, ms.ToArray());
                }
            }
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["width"] = cw; d["height"] = ch; d["left"] = b.Left; d["top"] = b.Top;
            d["windows"] = drawn;
            d["format"] = format; d["scale"] = scale;
            return d;
        }
        catch (Exception ex)
        {
            throw new Exception("后台截图失败[" + stage + "] bounds=" + b.Width + "x" + b.Height + "@" + b.Left + "," + b.Top + " path=" + outPath + ": " + ex.Message);
        }
    }

    // ---- commands --------------------------------------------------------
    static object CmdStatus()
    {
        string name = DesktopName;
        string active = InputDesktopName();
        bool exists = DesktopExists(name);
        List<Dictionary<string, object>> wins = exists ? ListForName(name) : new List<Dictionary<string, object>>();
        Rectangle b = ScreenBounds();
        Dictionary<string, object> r = new Dictionary<string, object>();
        r["ok"] = true;
        r["desktop"] = name;
        r["exists"] = exists;
        r["activeDesktop"] = active;
        r["background"] = true;
        r["sandboxActive"] = string.Equals(active, name, StringComparison.OrdinalIgnoreCase);
        r["screen"] = ScreenInfo(b, current: true);
        r["windows"] = wins;
        r["windowCount"] = wins.Count;
        return r;
    }

    static object ScreenInfo(Rectangle b, bool current)
    {
        Dictionary<string, object> s = new Dictionary<string, object>();
        s["left"] = b.Left; s["top"] = b.Top;
        s["width"] = b.Width; s["height"] = b.Height;
        return s;
    }

    static object CmdEnter()
    {
        string name = DesktopName;
        IntPtr h = EnsureDesktop(name);
        CloseDesktop(h);
        Dictionary<string, object> r = new Dictionary<string, object>();
        r["ok"] = true; r["desktop"] = name; r["activeDesktop"] = InputDesktopName(); r["background"] = true;
        r["message"] = "后台虚拟桌面已就绪（不切换用户屏幕）。";
        return r;
    }

    static object CmdLeave()
    {
        int released = 0;
        try { released = ReleaseAllHeld(); } catch { }
        Dictionary<string, object> r = new Dictionary<string, object>();
        r["ok"] = true; r["activeDesktop"] = InputDesktopName(); r["releasedKeys"] = released; r["background"] = true;
        r["message"] = "已隐藏预览并释放按键（用户屏幕全程未切换）。";
        return r;
    }

    static object CmdWindows()
    {
        string name = DesktopName;
        List<Dictionary<string, object>> wins = ListForName(name);
        Dictionary<string, object> r = new Dictionary<string, object>();
        r["ok"] = true; r["desktop"] = name; r["windows"] = wins;
        return r;
    }

    // ---- Low-integrity launch staging -------------------------------------
    // Files on some volumes/folders (e.g. sandboxed workspace folders) carry a Low mandatory
    // label. A GUI process started directly from such an executable inherits Low
    // IL and dies before it can create its window on the hidden desktop. Copy the
    // executable into our Medium-IL data directory first and launch it from there.
    static int GetFileIntegrityRid(string path)
    {
        IntPtr owner = IntPtr.Zero, group = IntPtr.Zero, dacl = IntPtr.Zero, sacl = IntPtr.Zero, sd = IntPtr.Zero;
        uint err = GetNamedSecurityInfoW(path, 1 /* SE_FILE_OBJECT */, 0x10 /* LABEL_SECURITY_INFORMATION */,
            out owner, out group, out dacl, out sacl, out sd);
        if (err != 0) return -1;
        try
        {
            if (sacl == IntPtr.Zero) return -1;
            int aceCount = Marshal.ReadInt16(sacl, 4) & 0xFFFF;
            for (uint i = 0; i < (uint)aceCount; i++)
            {
                IntPtr ace;
                if (!GetAce(sacl, i, out ace)) continue;
                if (Marshal.ReadByte(ace, 0) != 0x11 /* SYSTEM_MANDATORY_LABEL_ACE */) continue;
                IntPtr sid = new IntPtr(ace.ToInt64() + 8);
                if (!IsValidSid(sid)) continue;
                IntPtr cntPtr = GetSidSubAuthorityCount(sid);
                if (cntPtr == IntPtr.Zero) continue;
                byte cnt = Marshal.ReadByte(cntPtr);
                if (cnt == 0) continue;
                IntPtr ridPtr = GetSidSubAuthority(sid, (uint)(cnt - 1));
                if (ridPtr == IntPtr.Zero) continue;
                return Marshal.ReadInt32(ridPtr);
            }
            return -1;
        }
        catch { return -1; }
        finally { if (sd != IntPtr.Zero) LocalFree(sd); }
    }

    static bool NeedsMediumStaging(string exePath)
    {
        try
        {
            if (!File.Exists(exePath)) return false;
            int rid = GetFileIntegrityRid(exePath);
            // SECURITY_MANDATORY_UNTRUSTED_RID (0x0000) / LOW_RID (0x1000) are below Medium (0x2000).
            return rid >= 0 && rid < 0x2000;
        }
        catch { return false; }
    }

    static string StagingRoot()
    {
        string state = S("stateFile", "");
        string baseDir = !string.IsNullOrEmpty(state)
            ? Path.GetDirectoryName(state)
            : Path.Combine(Path.GetTempPath(), "dsh-local-desktop");
        return Path.Combine(baseDir, "staged");
    }

    static string StableHash8(string s)
    {
        uint h = 2166136261;
        string t = (s ?? "").ToLowerInvariant();
        foreach (char c in t) { h ^= c; h *= 16777619; }
        return h.ToString("x8");
    }

    static string StageExecutable(string src, out bool staged)
    {
        staged = false;
        string full;
        try { full = Path.GetFullPath(src.Trim().Trim('"')); } catch { return src; }
        if (!NeedsMediumStaging(full)) return src;
        string root = StagingRoot();
        Directory.CreateDirectory(root);
        string fileName = Path.GetFileName(full);
        string key = StableHash8(full);
        string dir = Path.Combine(root, key);
        Directory.CreateDirectory(dir);
        string dst = Path.Combine(dir, fileName);
        try
        {
            bool copy = true;
            try
            {
                FileInfo si = new FileInfo(full), di = new FileInfo(dst);
                if (di.Exists && di.Length == si.Length && di.LastWriteTimeUtc == si.LastWriteTimeUtc) copy = false;
            }
            catch { copy = true; }
            if (copy)
            {
                string tmp = dst + "." + Process.GetCurrentProcess().Id + ".tmp";
                File.Copy(full, tmp, true);
                try
                {
                    if (File.Exists(dst)) File.Delete(dst);
                    File.Move(tmp, dst);
                }
                catch
                {
                    // Previous staged copy is still running/locked: use a fresh directory.
                    string altDir = Path.Combine(root, key + "-" + DateTime.UtcNow.Ticks.ToString());
                    Directory.CreateDirectory(altDir);
                    string alt = Path.Combine(altDir, fileName);
                    if (File.Exists(alt)) File.Delete(alt);
                    File.Move(tmp, alt);
                    dst = alt;
                }
            }
            staged = true;
            return dst;
        }
        catch (Exception ex)
        {
            throw new Exception("目标程序位于低完整性（Low IL）目录，自动复制到普通目录失败: " + ex.Message);
        }
    }

    static object CmdLaunch()
    {
        string name = DesktopName;
        string command = S("command", "").Trim();
        if (command.Length == 0) throw new Exception("command 不能为空");
        string args = S("args", "");
        string workdir = S("workdir", "");
        // Resolve Start-menu shortcuts (.lnk) to their real target so packaged
        // and classic apps both work with desk_launch.
        if (command.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase) && File.Exists(command))
        {
            string[] sc = ResolveShortcut(command);
            if (sc == null || sc[0].Length == 0) throw new Exception("无法解析快捷方式: " + command);
            command = sc[0];
            if (args.Length == 0) args = sc[1];
            if (workdir.Length == 0) workdir = sc[2];
        }
        int waitMs = I("waitMs", 700);
        bool staged = false;
        string originalCommand = command.Trim().Trim('"');
        string launchCommand = command.Trim();
        if (File.Exists(originalCommand) && NeedsMediumStaging(originalCommand))
        {
            launchCommand = StageExecutable(originalCommand, out staged);
        }
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            string stem = launchCommand;
            bool needsQuote = stem.IndexOf(' ') >= 0 && !(stem.StartsWith("\"") && stem.EndsWith("\""));
            string cmdLine = (needsQuote ? "\"" + stem + "\"" : stem) + (args.Length > 0 ? " " + args : "");
            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpDesktop = "WinSta0\\" + name;
            PROCESS_INFORMATION pi;
            bool ok;
            // Make cmdLine mutable for CreateProcess.
            string mutable = cmdLine;
            ok = CreateProcessW(null, mutable, IntPtr.Zero, IntPtr.Zero, false,
                0x00000400 /* CREATE_UNICODE_ENVIRONMENT */, IntPtr.Zero,
                workdir.Length > 0 ? workdir : null, ref si, out pi);
            if (!ok) throw new Exception("CreateProcessW failed, Win32 error " + Marshal.GetLastWin32Error());
            int pid = pi.dwProcessId;
            CloseHandle(pi.hThread);
            bool exited = false;
            uint exitCode = 259; // STILL_ACTIVE
            if (waitMs > 0) Thread.Sleep(Math.Min(waitMs, 10000));
            try
            {
                if (GetExitCodeProcess(pi.hProcess, out exitCode) && exitCode != 259) exited = true;
            }
            catch { }
            CloseHandle(pi.hProcess);
            try { SaveFocus(IntPtr.Zero, IntPtr.Zero); } catch { }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["pid"] = pid; r["commandLine"] = cmdLine; r["background"] = true;
            if (staged)
            {
                r["staged"] = true;
                r["stagedFrom"] = originalCommand;
                r["stagedTo"] = launchCommand;
            }
            if (exited)
            {
                r["exited"] = true; r["exitCode"] = (int)exitCode;
                r["warning"] = "进程启动后很快退出（exitCode " + exitCode + "），没有可操作的窗口；请检查程序是否依赖同目录 DLL/资源、是否需要命令行参数，或是否被低完整性/权限策略阻止。";
            }
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static string[] ResolveShortcut(string lnkPath)
    {
        object shell = null;
        object shortcut = null;
        try
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return null;
            shell = Activator.CreateInstance(shellType);
            shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            Type scType = shortcut.GetType();
            string target = Convert.ToString(scType.InvokeMember("TargetPath", BindingFlags.GetProperty, null, shortcut, null));
            string args = Convert.ToString(scType.InvokeMember("Arguments", BindingFlags.GetProperty, null, shortcut, null));
            string wd = Convert.ToString(scType.InvokeMember("WorkingDirectory", BindingFlags.GetProperty, null, shortcut, null));
            return new string[] { target ?? "", args ?? "", wd ?? "" };
        }
        catch { return null; }
        finally
        {
            if (shortcut != null && Marshal.IsComObject(shortcut)) Marshal.FinalReleaseComObject(shortcut);
            if (shell != null && Marshal.IsComObject(shell)) Marshal.FinalReleaseComObject(shell);
        }
    }

    static object CmdListApps()
    {
        List<string> dirs = new List<string>();
        string common = Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu);
        string user = Environment.GetFolderPath(Environment.SpecialFolder.StartMenu);
        if (!string.IsNullOrEmpty(common)) dirs.Add(Path.Combine(common, "Programs"));
        if (!string.IsNullOrEmpty(user)) dirs.Add(Path.Combine(user, "Programs"));
        List<string> files = new List<string>();
        foreach (string dir in dirs)
        {
            try
            {
                if (Directory.Exists(dir))
                    files.AddRange(Directory.GetFiles(dir, "*.lnk", SearchOption.AllDirectories));
            }
            catch { }
        }
        files.Sort(StringComparer.OrdinalIgnoreCase);
        List<Dictionary<string, object>> apps = new List<Dictionary<string, object>>();
        HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string f in files)
        {
            try
            {
                string nm = Path.GetFileNameWithoutExtension(f);
                string key = nm + "|" + f;
                if (!seen.Add(key)) continue;
                string[] sc = ResolveShortcut(f);
                if (sc == null || sc[0].Length == 0) continue;
                Dictionary<string, object> a = new Dictionary<string, object>();
                a["name"] = nm;
                a["target"] = sc[0];
                a["args"] = sc[1];
                a["workdir"] = sc[2];
                a["lnk"] = f;
                apps.Add(a);
            }
            catch { }
        }
        Dictionary<string, object> r = new Dictionary<string, object>();
        r["ok"] = true; r["apps"] = apps;
        return r;
    }

    static object CmdMove()
    {
        string name = DesktopName;
        double nx = D("x", -1), ny = D("y", -1);
        if (nx < 0 || nx > 1000 || ny < 0 || ny > 1000) throw new Exception("x/y 须为 0-1000 的归一化坐标");
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            DoMove(hDesk, req);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["x"] = nx; r["y"] = ny; r["background"] = true;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdScreenshot()
    {
        string name = DesktopName;
        string outPath = S("path", "");
        if (outPath.Length == 0) throw new Exception("path 不能为空");
        int delayMs = Math.Max(0, Math.Min(5000, I("delayMs", 120)));
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            if (delayMs > 0) Thread.Sleep(delayMs);
            Dictionary<string, object> data = CaptureBackgroundTo(hDesk, outPath);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["path"] = outPath;
            r["width"] = data["width"]; r["height"] = data["height"];
            r["left"] = data["left"]; r["top"] = data["top"];
            r["windows"] = data["windows"];
            r["activeDesktop"] = InputDesktopName();
            r["background"] = true;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdClick()
    {
        string name = DesktopName;
        double nx = D("x", -1), ny = D("y", -1);
        if (nx < 0 || nx > 1000 || ny < 0 || ny > 1000) throw new Exception("x/y 须为 0-1000 的归一化坐标");
        string button = S("button", "left");
        int count = Math.Max(1, Math.Min(3, I("count", 1)));
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            DoClick(hDesk, req);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["x"] = nx; r["y"] = ny; r["button"] = button; r["count"] = count; r["background"] = true;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdDrag()
    {
        string name = DesktopName;
        double fx = D("fromX", -1), fy = D("fromY", -1), tx = D("toX", -1), ty = D("toY", -1);
        if (fx < 0 || fx > 1000 || fy < 0 || fy > 1000 || tx < 0 || tx > 1000 || ty < 0 || ty > 1000)
            throw new Exception("拖拽坐标须为 0-1000");
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            DoDrag(hDesk, req);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["fromX"] = fx; r["fromY"] = fy; r["toX"] = tx; r["toY"] = ty; r["background"] = true;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdScroll()
    {
        string name = DesktopName;
        int delta = I("delta", 0);
        if (delta == 0) throw new Exception("delta 不能为 0");
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            DoScroll(hDesk, req);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["delta"] = delta; r["background"] = true;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdType()
    {
        string name = DesktopName;
        string text = S("text", "");
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            DoType(hDesk, req);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["length"] = text.Length; r["background"] = true;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdKey()
    {
        string name = DesktopName;
        string keys = S("keys", "");
        if (keys.Trim().Length == 0) throw new Exception("keys 不能为空");
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            DoKey(hDesk, req);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["keys"] = keys; r["background"] = true;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdKeyDown()
    {
        string name = DesktopName;
        string keys = S("keys", S("key", ""));
        if (keys.Trim().Length == 0) throw new Exception("key 不能为空");
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            HeldDown(hDesk, keys);
            List<Dictionary<string, object>> held = ReadHeld(HeldStatePath());
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["keys"] = keys; r["background"] = true;
            r["held"] = HeldNames(held); r["heldCount"] = held.Count;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdKeyUp()
    {
        string name = DesktopName;
        string keys = S("keys", S("key", ""));
        if (keys.Trim().Length == 0) throw new Exception("key 不能为空");
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            int left = HeldUp(hDesk, keys);
            List<Dictionary<string, object>> held = ReadHeld(HeldStatePath());
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["keys"] = keys; r["background"] = true;
            r["held"] = HeldNames(held); r["heldCount"] = left;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdClipGet()
    {
        string text = ClipGetText();
        Dictionary<string, object> r = new Dictionary<string, object>();
        r["ok"] = true; r["text"] = text; r["length"] = text.Length;
        return r;
    }

    static object CmdClipSet()
    {
        string text = S("text", "");
        ClipSetText(text);
        Dictionary<string, object> r = new Dictionary<string, object>();
        r["ok"] = true; r["length"] = text.Length;
        return r;
    }

    static object CmdCopySelection()
    {
        string name = DesktopName;
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            bool changed; string text;
            DoCopySelection(hDesk, out changed, out text);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["copied"] = changed; r["changed"] = changed; r["background"] = true;
            r["text"] = text ?? ""; r["length"] = (text ?? "").Length;
            return r;
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdBatch()
    {
        string name = DesktopName;
        object rawSteps;
        if (!req.TryGetValue("steps", out rawSteps) || rawSteps == null) throw new Exception("steps 不能为空");
        if (rawSteps is string) throw new Exception("steps 必须是数组");
        System.Collections.IEnumerable seq = rawSteps as System.Collections.IEnumerable;
        if (seq == null) throw new Exception("steps 必须是数组");
        List<object> stepList = new List<object>();
        foreach (object o in seq) stepList.Add(o);
        object[] steps = stepList.ToArray();
        if (steps.Length == 0) throw new Exception("steps 不能为空数组");
        if (steps.Length > 40) throw new Exception("steps 最多 40 步");
        string shotPath = S("path", "");
        int totalWait = 0;
        for (int i = 0; i < steps.Length; i++)
        {
            Dictionary<string, object> st = steps[i] as Dictionary<string, object>;
            if (st != null && S(st, "action", "").Trim().ToLowerInvariant() == "wait")
                totalWait += Math.Max(0, Math.Min(5000, I(st, "ms", 300)));
        }
        if (totalWait > 15000) throw new Exception("wait 总时长超过 15 秒，请拆成多次 desk_batch");
        IntPtr hDesk = EnsureDesktop(name);
        try
        {
            List<object> results = new List<object>();
            List<int> batchHeld = new List<int>();
            try
            {
                for (int idx = 0; idx < steps.Length; idx++)
                {
                    Dictionary<string, object> st = steps[idx] as Dictionary<string, object>;
                    if (st == null) throw new Exception("steps[" + idx + "] 必须是对象");
                    string action = S(st, "action", "").Trim().ToLowerInvariant();
                    Dictionary<string, object> sr = new Dictionary<string, object>();
                    sr["index"] = idx; sr["action"] = action;
                    try
                    {
                        switch (action)
                        {
                            case "click": DoClick(hDesk, st); break;
                            case "move": case "hover": DoMove(hDesk, st); break;
                            case "drag": DoDrag(hDesk, st); break;
                            case "scroll": DoScroll(hDesk, st); break;
                            case "type": DoType(hDesk, st); break;
                            case "key": case "hotkey": case "press": DoKey(hDesk, st); break;
                            case "key_down":
                                foreach (string token in SplitKeys(S(st, "keys", "")))
                                {
                                    ushort vk = VkOf(token);
                                    if (!IsModifier(vk)) PostKeyEventToFocus(hDesk, vk, false, false);
                                    batchHeld.Add((int)vk);
                                }
                                break;
                            case "key_up":
                                foreach (string token in SplitKeys(S(st, "keys", "")))
                                {
                                    ushort vk = VkOf(token);
                                    if (!IsModifier(vk)) PostKeyEventToFocus(hDesk, vk, true, false);
                                    batchHeld.Remove((int)vk);
                                }
                                break;
                            case "wait":
                                int ms = Math.Max(0, Math.Min(5000, I(st, "ms", 300)));
                                Thread.Sleep(ms); sr["ms"] = ms; break;
                            case "screenshot": break;
                            default: throw new Exception("不支持的动作: " + action);
                        }
                        results.Add(sr);
                    }
                    catch (Exception ex)
                    {
                        throw new Exception("steps[" + idx + "] " + action + " 失败: " + ex.Message);
                    }
                }
                Dictionary<string, object> r = new Dictionary<string, object>();
                r["ok"] = true; r["desktop"] = name; r["count"] = steps.Length; r["steps"] = results; r["background"] = true;
                if (shotPath.Length > 0)
                {
                    Dictionary<string, object> shot = CaptureBackgroundTo(hDesk, shotPath);
                    r["path"] = shotPath; r["width"] = shot["width"]; r["height"] = shot["height"];
                    r["windows"] = shot["windows"];
                }
                return r;
            }
            finally
            {
                for (int i = batchHeld.Count - 1; i >= 0; i--)
                {
                    try { PostKeyEventToFocus(hDesk, (ushort)batchHeld[i], true, false); } catch { }
                }
            }
        }
        finally { CloseDesktop(hDesk); }
    }

    static object CmdClose()
    {
        string name = DesktopName;
        int pidFilter = I("pid", 0);
        IntPtr h = OpenDesktop(name, DESKTOP_READOBJECTS | DESKTOP_ENUMERATE);
        if (h == IntPtr.Zero) throw new Exception("独立桌面不存在或打不开");
        try
        {
            List<Dictionary<string, object>> wins = WindowList(h, true);
            List<object> closed = new List<object>();
            List<object> failed = new List<object>();
            foreach (Dictionary<string, object> w in wins)
            {
                int pid = Convert.ToInt32(w["pid"]);
                if (pidFilter > 0 && pid != pidFilter) continue;
                string title = Convert.ToString(w["title"]);
                if (string.IsNullOrEmpty(title)) continue;
                IntPtr hwnd = new IntPtr(Convert.ToInt64(w["hwnd"]));
                if (PostMessageW(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero)) closed.Add(title);
                else failed.Add(title);
            }
            Thread.Sleep(250);
            try { SaveFocus(IntPtr.Zero, IntPtr.Zero); } catch { }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["ok"] = true; r["desktop"] = name; r["closed"] = closed; r["failed"] = failed; r["background"] = true;
            return r;
        }
        finally { CloseDesktop(h); }
    }

    // Long-running preview daemon: captures the hidden desktop with PrintWindow
    // (no screen switch) and atomically replaces `path`.
    // Default mode: PNG every intervalMs (>=120ms) for compatibility.
    // High-FPS mode: caller may pass format:"jpeg", intervalMs down to 1,
    // jpegQuality, scale and a statsFile; the loop continuously writes JPEG
    // frames using a 1ms timer resolution and records measured FPS.
    static object CmdPreview()
    {
        string name = DesktopName;
        string outPath = S("path", "");
        if (outPath.Length == 0) throw new Exception("path 不能为空");
        string stopFile = S("stopFile", "");
        string format = S("format", "png").Trim().ToLowerInvariant();
        if (format == "jpg") format = "jpeg";
        if (format != "jpeg") format = "png";
        int interval = format == "jpeg"
            ? Math.Max(1, Math.Min(5000, I("intervalMs", 33)))
            : Math.Max(120, Math.Min(5000, I("intervalMs", 450)));
        int targetFps = Math.Max(1, Math.Min(1000, I("fps", 1000 / Math.Max(1, interval))));
        int jpegQuality = Math.Max(20, Math.Min(100, I("jpegQuality", 82)));
        double scale = Math.Max(0.2, Math.Min(1.0, D("scale", 1.0)));
        bool watermark = I("watermark", format == "png" ? 1 : 0) != 0;
        int captureFlag = Math.Max(0, Math.Min(2, I("captureFlag", 2)));
        string statsFile = S("statsFile", "");
        int maxMs = Math.Max(1000, Math.Min(3600000, I("maxMs", 1200000)));
        string tmp = outPath + ".tmp";
        IntPtr hDesk = EnsureDesktop(name);
        Stopwatch sw = Stopwatch.StartNew();
        int frames = 0;
        double lastFrameMs = 0;
        int lastW = 0, lastH = 0;
        long nextStatsAt = 0;
        bool timerRaised = false;
        if (interval < 50)
        {
            try { timeBeginPeriod(1); timerRaised = true; } catch { }
        }
        try
        {
            double nextDueMs = 0;
            while (true)
            {
                if (stopFile.Length > 0 && File.Exists(stopFile)) break;
                if (sw.ElapsedMilliseconds > maxMs) break;
                try
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
                    Stopwatch frameSw = Stopwatch.StartNew();
                    Dictionary<string, object> cap = CaptureBackgroundToEx(hDesk, tmp, format, jpegQuality, scale, watermark, captureFlag);
                    frameSw.Stop();
                    lastFrameMs = frameSw.Elapsed.TotalMilliseconds;
                    try { lastW = Convert.ToInt32(cap["width"]); lastH = Convert.ToInt32(cap["height"]); } catch { }
                    // Atomic replace so HTTP readers never see a missing/partial frame
                    // between File.Delete and File.Move.
                    if (!MoveFileExW(tmp, outPath, 0x1 | 0x8))
                    {
                        if (File.Exists(outPath)) File.Delete(outPath);
                        File.Move(tmp, outPath);
                    }
                    frames++;
                }
                catch { }
                long nowMs = sw.ElapsedMilliseconds;
                if (statsFile.Length > 0 && nowMs >= nextStatsAt)
                {
                    try
                    {
                        Dictionary<string, object> st = new Dictionary<string, object>();
                        st["frames"] = frames;
                        st["elapsedMs"] = nowMs;
                        st["fps"] = nowMs > 0 ? Math.Round(frames * 1000.0 / nowMs, 1) : 0;
                        st["targetFps"] = targetFps;
                        st["lastFrameMs"] = Math.Round(lastFrameMs, 1);
                        st["intervalMs"] = interval;
                        st["format"] = format;
                        st["width"] = lastW; st["height"] = lastH;
                        st["scale"] = scale;
                        string statsTmp = statsFile + ".tmp";
                        File.WriteAllText(statsTmp, serializer.Serialize(st), new UTF8Encoding(false));
                        if (File.Exists(statsFile)) File.Delete(statsFile);
                        File.Move(statsTmp, statsFile);
                        nextStatsAt = nowMs + 500;
                    }
                    catch { }
                }
                // Target-rate pacing. If capture is already slower than the
                // requested interval, run back-to-back and report the real FPS.
                double due = nextDueMs + interval;
                double nowFine = sw.Elapsed.TotalMilliseconds;
                if (due <= nowFine) { nextDueMs = nowFine; continue; }
                nextDueMs = due;
                double remain = due - sw.Elapsed.TotalMilliseconds;
                if (remain > 2.0) Thread.Sleep((int)(remain - 1.0));
                while (remain > 0)
                {
                    if (stopFile.Length > 0 && File.Exists(stopFile)) break;
                    if (sw.ElapsedMilliseconds > maxMs) break;
                    remain = due - sw.Elapsed.TotalMilliseconds;
                    if (remain > 1.0) { Thread.Sleep(1); continue; }
                    if (remain > 0) Thread.SpinWait(200);
                }
            }
        }
        finally
        {
            if (timerRaised) { try { timeEndPeriod(1); } catch { } }
            CloseDesktop(hDesk);
        }
        Dictionary<string, object> r = new Dictionary<string, object>();
        r["ok"] = true; r["desktop"] = name; r["frames"] = frames; r["background"] = true;
        r["fps"] = sw.ElapsedMilliseconds > 0 ? Math.Round(frames * 1000.0 / sw.ElapsedMilliseconds, 1) : 0;
        r["targetFps"] = targetFps; r["lastFrameMs"] = Math.Round(lastFrameMs, 1);
        r["format"] = format; r["width"] = lastW; r["height"] = lastH; r["scale"] = scale;
        return r;
    }

    static object Dispatch(string cmd)
    {
        switch (cmd)
        {
            case "status": return CmdStatus();
            case "enter": return CmdEnter();
            case "leave": return CmdLeave();
            case "windows": return CmdWindows();
            case "launch": return CmdLaunch();
            case "listapps": return CmdListApps();
            case "move": return CmdMove();
            case "screenshot": return CmdScreenshot();
            case "click": return CmdClick();
            case "drag": return CmdDrag();
            case "scroll": return CmdScroll();
            case "type": return CmdType();
            case "key": return CmdKey();
            case "keydown": return CmdKeyDown();
            case "keyup": return CmdKeyUp();
            case "clipget": return CmdClipGet();
            case "clipset": return CmdClipSet();
            case "copyselection": return CmdCopySelection();
            case "batch": return CmdBatch();
            case "close": return CmdClose();
            case "preview": return CmdPreview();
            default: throw new Exception("未知命令: " + cmd);
        }
    }

    static Dictionary<string, object> ExecuteRequest(Dictionary<string, object> request)
    {
        req = request;
        Dictionary<string, object> result = new Dictionary<string, object>();
        try
        {
            if (req == null) throw new Exception("请求不是 JSON 对象");
            string cmd = S("cmd", "");
            object data = Dispatch(cmd);
            Dictionary<string, object> d = data as Dictionary<string, object>;
            if (d != null)
            {
                foreach (KeyValuePair<string, object> kv in d) result[kv.Key] = kv.Value;
            }
            else { result["ok"] = true; result["data"] = data; }
        }
        catch (Exception ex)
        {
            result["ok"] = false;
            result["error"] = ex.Message;
            try { result["hr"] = Marshal.GetHRForException(ex); } catch { }
        }
        return result;
    }

    // Persistent interactive helper: one process serves JSON-line requests from
    // stdin, so interactive preview input does not pay a .NET process start per
    // click/key. Each line is one request JSON, each response is one JSON line.
    static int ServeLoop()
    {
        try { Console.InputEncoding = new UTF8Encoding(false); } catch { }
        while (true)
        {
            string line;
            try { line = Console.In.ReadLine(); } catch { break; }
            if (line == null) break;
            if (line.Trim().Length == 0) continue;
            Dictionary<string, object> result;
            try
            {
                Dictionary<string, object> request = serializer.Deserialize<Dictionary<string, object>>(line);
                if (request == null) throw new Exception("请求不是 JSON 对象");
                result = ExecuteRequest(request);
            }
            catch (Exception ex)
            {
                result = new Dictionary<string, object>();
                result["ok"] = false; result["error"] = ex.Message;
            }
            try
            {
                Console.WriteLine(serializer.Serialize(result));
                Console.Out.Flush();
            }
            catch { break; }
        }
        return 0;
    }

    static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        try { SetProcessDPIAware(); } catch { }
        if (args.Length >= 1 && args[0] == "--serve") return ServeLoop();

        try
        {
            if (args.Length < 1) throw new Exception("缺少请求文件参数");
            string json = File.ReadAllText(args[0], Encoding.UTF8);
            Dictionary<string, object> request = serializer.Deserialize<Dictionary<string, object>>(json);
            if (request == null) throw new Exception("请求不是 JSON 对象");
            Console.WriteLine(serializer.Serialize(ExecuteRequest(request)));
        }
        catch (Exception ex)
        {
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["ok"] = false;
            result["error"] = ex.Message;
            try { result["hr"] = Marshal.GetHRForException(ex); } catch { }
            Console.WriteLine(serializer.Serialize(result));
        }
        return 0;
    }
}

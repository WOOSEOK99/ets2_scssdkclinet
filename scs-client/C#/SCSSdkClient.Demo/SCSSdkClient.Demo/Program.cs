using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Windows.Forms;

namespace SCSSdkClient.Demo
{
    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            if (args.Length > 0 && args[0] == "--repair-urlacl")
                return UrlReservations.Repair(args);

            Application.Run(new SCSSdkClientDemo());
            return 0;
        }
    }

    internal sealed class UrlReservations : IDisposable
    {
        internal const string Loopback = "http://127.0.0.1:25555/";
        internal const string Localhost = "http://localhost:25555/";
        internal const string Wildcard = "http://+:25555/";

        // HTTP Server API를 사용해 Windows 표시 언어와 관계없이 정확한 URL만 조회한다.
        private const int Config = 2;
        private const int UrlAcl = 2;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Query
        {
            public int Mode;
            public string Prefix;
            public int Token;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Reservation
        {
            public string Prefix;
            public string Sddl;
        }

        [DllImport("httpapi.dll")]
        private static extern int HttpInitialize(int version, int flags, IntPtr reserved);
        [DllImport("httpapi.dll")]
        private static extern int HttpTerminate(int flags, IntPtr reserved);
        [DllImport("httpapi.dll")]
        private static extern int HttpQueryServiceConfiguration(IntPtr handle, int id, ref Query query,
            int querySize, IntPtr output, int outputSize, out int required, IntPtr overlapped);
        [DllImport("httpapi.dll")]
        private static extern int HttpSetServiceConfiguration(IntPtr handle, int id, ref Reservation value,
            int size, IntPtr overlapped);
        [DllImport("httpapi.dll")]
        private static extern int HttpDeleteServiceConfiguration(IntPtr handle, int id, ref Reservation value,
            int size, IntPtr overlapped);

        private static void Check(int error)
        {
            if (error != 0) throw new Win32Exception(error);
        }

        public UrlReservations()
        {
            Check(HttpInitialize(1, Config, IntPtr.Zero));
        }

        public void Dispose() => HttpTerminate(Config, IntPtr.Zero);

        public string Read(string prefix)
        {
            var query = new Query { Prefix = prefix };
            int size = Marshal.SizeOf<Query>();
            int result = HttpQueryServiceConfiguration(IntPtr.Zero, UrlAcl, ref query, size,
                IntPtr.Zero, 0, out int required, IntPtr.Zero);
            if (result == 2 || result == 1168) return null;
            if (result != 122) throw new Win32Exception(result);
            IntPtr buffer = Marshal.AllocHGlobal(required);
            try
            {
                Check(HttpQueryServiceConfiguration(IntPtr.Zero, UrlAcl, ref query, size,
                    buffer, required, out _, IntPtr.Zero));
                return Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size));
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }

        private static void Set(string prefix, string sddl)
        {
            var value = new Reservation { Prefix = prefix, Sddl = sddl };
            Check(HttpSetServiceConfiguration(IntPtr.Zero, UrlAcl, ref value, Marshal.SizeOf<Reservation>(), IntPtr.Zero));
        }

        private static void Delete(string prefix)
        {
            var value = new Reservation { Prefix = prefix };
            Check(HttpDeleteServiceConfiguration(IntPtr.Zero, UrlAcl, ref value, Marshal.SizeOf<Reservation>(), IntPtr.Zero));
        }

        internal static int RequestRepair()
        {
            using (var identity = WindowsIdentity.GetCurrent())
            using (var process = Process.Start(new ProcessStartInfo {
                FileName = Application.ExecutablePath,
                Arguments = "--repair-urlacl " + identity.User.Value,
                UseShellExecute = true,
                Verb = "runas"
            }))
            {
                process.WaitForExit();
                return process.ExitCode;
            }
        }

        internal static int Repair(string[] args)
        {
            try
            {
                if (args.Length != 2) throw new ArgumentException("권한 설정에 사용할 계정을 확인하세요.");
                var user = new SecurityIdentifier(args[1]);
                if (!user.IsAccountSid()) throw new ArgumentException("Windows 계정 SID를 확인하세요.");
                using (var reservations = new UrlReservations())
                    return reservations.Update(user);
            }
            catch (Exception ex)
            {
                MessageBox.Show("URL 예약을 변경하지 못했습니다. 관리자 권한과 기존 예약을 확인하세요.\n" + ex.Message,
                    "권한 설정 오류", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }

        private static string GrantListen(string sddl, SecurityIdentifier user)
        {
            const int listen = 0x20000000; // GENERIC_EXECUTE
            var descriptor = new RawSecurityDescriptor(sddl ?? "D:");
            var acl = descriptor.DiscretionaryAcl;
            if (acl == null) throw new InvalidOperationException("기존 예약에 접근 제어 목록이 없습니다.");
            const int all = 0x10000000; // GENERIC_ALL
            var entries = acl.OfType<QualifiedAce>().Where(ace =>
                ace.SecurityIdentifier.Equals(user) && (ace.AccessMask & (listen | all)) != 0);
            if (entries.Any(ace => ace.AceQualifier == AceQualifier.AccessDenied))
                throw new InvalidOperationException("현재 계정에 명시적인 거부 규칙이 있습니다. 관리자에게 확인하세요.");
            if (entries.Any(ace => ace.AceQualifier == AceQualifier.AccessAllowed))
                return sddl;

            acl.InsertAce(acl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, listen, user, false, null));
            return descriptor.GetSddlForm(AccessControlSections.All);
        }

        private int Update(SecurityIdentifier user)
        {
            var changes = new[] { Loopback, Localhost, Wildcard }.Select(url => {
                string original = Read(url);
                return (Url: url, Original: original, Updated: url == Wildcard ? null : GrantListen(original, user));
            }).Where(entry => entry.Original != entry.Updated).ToArray();
            if (changes.Length == 0) return 0;

            if (changes.Any(entry => entry.Url == Wildcard) && MessageBox.Show(
                "http://+:25555/ 예약이 로컬 주소와 충돌합니다. 다른 프로그램의 접속에 영향을 줄 수 있습니다.\n" +
                $"기존 예약을 백업한 후 이 예약을 제거하고 {user.Translate(typeof(NTAccount))} 계정에 로컬 접속 권한을 추가하시겠습니까?",
                "전체 주소 예약 제거 확인", MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                MessageBoxDefaultButton.Button2) != DialogResult.Yes) return 2;

            string backup = null;
            if (changes.Any(entry => entry.Original != null))
            {
                backup = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "ETS2-urlacl-" + Guid.NewGuid().ToString("N") + ".txt");
                using (var file = new StreamWriter(new FileStream(backup, FileMode.CreateNew), Encoding.UTF8))
                {
                    file.WriteLine("서버를 종료하고 관리자 명령 프롬프트에서 변경된 주소의 명령만 실행하세요.");
                    foreach (var entry in changes)
                    {
                        if (entry.Updated != null)
                            file.WriteLine("netsh http delete urlacl url=" + entry.Url);
                        if (entry.Original != null)
                            file.WriteLine($"netsh http add urlacl url={entry.Url} sddl=\"{entry.Original}\"");
                    }
                }
            }

            int applied = 0;
            try
            {
                foreach (var entry in changes)
                {
                    Replace(entry.Url, entry.Original, entry.Updated);
                    applied++;
                }
            }
            catch
            {
                // 앞서 변경한 주소만 역순으로 복구한다.
                foreach (var entry in changes.Take(applied).Reverse())
                    Replace(entry.Url, entry.Updated, entry.Original);
                throw;
            }
            finally
            {
                if (backup != null)
                    MessageBox.Show("기존 예약 복구 명령을 저장했습니다.\n" + backup, "URL 예약 백업");
            }
            return 0;
        }

        private void Replace(string prefix, string original, string updated)
        {
            if (Read(prefix) != original)
                throw new InvalidOperationException("다른 프로그램이 URL 예약을 변경했습니다. 다시 시도하세요.");
            if (original != null) Delete(prefix);
            if (updated == null) return;
            try { Set(prefix, updated); }
            catch
            {
                if (original != null) Set(prefix, original);
                throw;
            }
        }
    }
}

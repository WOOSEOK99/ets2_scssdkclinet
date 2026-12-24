using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace SCSSdkClient.Demo {
    internal sealed class JournalDatabase : IDisposable {
        private const string Library = "winsqlite3.dll";
        private IntPtr _db;

        public JournalDatabase(string path) {
            int status = sqlite3_open_v2(Utf8(path), out _db, 2 | 4 | 0x10000, IntPtr.Zero);
            try {
                Check(status);
                Check(sqlite3_busy_timeout(_db, 2500));
                Execute("PRAGMA journal_mode=WAL");
            } catch {
                Dispose();
                throw;
            }
        }

        public void Execute(string sql, params string[] args) => Run(sql, null, args);

        public List<string> Read(string sql, params string[] args) {
            var rows = new List<string>();
            Run(sql, rows, args);
            return rows;
        }

        private void Run(string sql, List<string> rows, string[] args) {
            int status = sqlite3_prepare_v2(_db, Utf8(sql), -1, out var statement, IntPtr.Zero);
            try {
                Check(status);
                for (int i = 0; i < args.Length; i++) {
                    Check(args[i] == null ? sqlite3_bind_null(statement, i + 1) :
                        sqlite3_bind_text(statement, i + 1, Utf8(args[i]), -1, new IntPtr(-1)));
                }
                while ((status = sqlite3_step(statement)) == 100) {
                    if (rows != null) rows.Add(FromUtf8(sqlite3_column_text(statement, 0), sqlite3_column_bytes(statement, 0)));
                }
                if (status != 101) Check(status);
            } finally { if (statement != IntPtr.Zero) sqlite3_finalize(statement); }
        }

        public void Transaction(Action action) {
            Execute("BEGIN IMMEDIATE");
            try { action(); Execute("COMMIT"); }
            catch { Execute("ROLLBACK"); throw; }
        }

        private void Check(int status) {
            if (status == 0) return;
            IntPtr message = sqlite3_errmsg(_db);
            int length = 0;
            while (message != IntPtr.Zero && Marshal.ReadByte(message, length) != 0) length++;
            throw new InvalidOperationException($"SQLite {status}: {FromUtf8(message, length)}");
        }

        private static byte[] Utf8(string text) => Encoding.UTF8.GetBytes(text + "\0");

        private static string FromUtf8(IntPtr pointer, int length) {
            if (pointer == IntPtr.Zero) return null;
            if (length == 0) return "";
            var data = new byte[length];
            Marshal.Copy(pointer, data, 0, length);
            return Encoding.UTF8.GetString(data);
        }

        public void Dispose() {
            if (_db == IntPtr.Zero) return;
            sqlite3_close_v2(_db);
            _db = IntPtr.Zero;
        }

        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_open_v2(byte[] name, out IntPtr db, int flags, IntPtr vfs);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_close_v2(IntPtr db);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_busy_timeout(IntPtr db, int milliseconds);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern IntPtr sqlite3_errmsg(IntPtr db);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int count, out IntPtr statement, IntPtr tail);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_bind_text(IntPtr statement, int index, byte[] text, int length, IntPtr destructor);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_bind_null(IntPtr statement, int index);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_step(IntPtr statement);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern IntPtr sqlite3_column_text(IntPtr statement, int index);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_column_bytes(IntPtr statement, int index);
        [DllImport(Library, CallingConvention = CallingConvention.Cdecl)]
        private static extern int sqlite3_finalize(IntPtr statement);
    }
}

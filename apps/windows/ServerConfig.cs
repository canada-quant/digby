using System.Text.Json;

namespace Digby.Shell;

/// Runtime-configurable server origin for Digby Windows Desktop (SOTA Phase 3B).
///
/// Lets self-hosters use the signed GitHub Release installer against their own
/// Digby instance (via File → Change Server…, %LOCALAPPDATA%\Digby\server.json,
/// or DIGBY_SERVER_URL) without editing C# sources or recompiling.
///
/// Defaults cleanly to https://digby.ai when unset. Accepts https:// URLs or
/// loopback http://localhost / http://127.0.0.1 only.
internal static class ServerConfig
{
    public const string DefaultOrigin = "https://digby.ai";

    private sealed class StoredConfig
    {
        public string? ServerUrl { get; set; }
    }

    private static string? _cachedOrigin;

    private static string ConfigPath() => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Digby",
        "server.json");

    public static bool TryNormalizeOrigin(string? raw, out string normalized)
    {
        normalized = DefaultOrigin;
        var s = (raw ?? "").Trim();
        if (string.IsNullOrEmpty(s))
        {
            return false;
        }
        if (!s.Contains("://", StringComparison.Ordinal))
        {
            var isLoop = s.StartsWith("localhost", StringComparison.OrdinalIgnoreCase)
                || s.StartsWith("127.0.0.1", StringComparison.OrdinalIgnoreCase);
            s = (isLoop ? "http://" : "https://") + s;
        }
        if (!Uri.TryCreate(s, UriKind.Absolute, out var uri))
        {
            return false;
        }
        var scheme = uri.Scheme.ToLowerInvariant();
        var host = uri.Host.ToLowerInvariant();
        if (string.IsNullOrEmpty(host))
        {
            return false;
        }
        var isLoopback = host == "localhost" || host == "127.0.0.1";
        if (scheme != "https" && !(scheme == "http" && isLoopback))
        {
            return false;
        }
        var portPart = uri.IsDefaultPort ? "" : $":{uri.Port}";
        normalized = $"{scheme}://{host}{portPart}";
        return true;
    }

    public static string Origin
    {
        get
        {
            var envVal = Environment.GetEnvironmentVariable("DIGBY_SERVER_URL");
            if (!string.IsNullOrWhiteSpace(envVal) && TryNormalizeOrigin(envVal, out var envNorm))
            {
                return envNorm;
            }
            if (_cachedOrigin is not null)
            {
                return _cachedOrigin;
            }
            try
            {
                var path = ConfigPath();
                if (File.Exists(path))
                {
                    var stored = JsonSerializer.Deserialize<StoredConfig>(File.ReadAllText(path));
                    if (!string.IsNullOrWhiteSpace(stored?.ServerUrl) &&
                        TryNormalizeOrigin(stored.ServerUrl, out var storedNorm))
                    {
                        _cachedOrigin = storedNorm;
                        return storedNorm;
                    }
                }
            }
            catch
            {
                // Corrupt config falls back cleanly to default origin.
            }
            _cachedOrigin = DefaultOrigin;
            return DefaultOrigin;
        }
    }

    public static string HomeUrl => Origin + "/";
    public static string ApiBaseUrl => Origin + "/api";
    public static string UpdateFeedUrl => Origin + "/windows-latest.json";

    public static string Host
    {
        get
        {
            return Uri.TryCreate(Origin, UriKind.Absolute, out var uri)
                ? uri.Host.ToLowerInvariant()
                : "digby.ai";
        }
    }

    public static bool IsAppHost(string candidateHost)
    {
        var configured = Host;
        return candidateHost.Equals(configured, StringComparison.OrdinalIgnoreCase)
            || candidateHost.EndsWith("." + configured, StringComparison.OrdinalIgnoreCase);
    }

    public static bool SaveOrigin(string? raw)
    {
        var trimmed = (raw ?? "").Trim();
        var path = ConfigPath();
        if (string.IsNullOrEmpty(trimmed))
        {
            _cachedOrigin = DefaultOrigin;
            try { if (File.Exists(path)) File.Delete(path); } catch { /* ignore */ }
            return true;
        }
        if (!TryNormalizeOrigin(trimmed, out var norm))
        {
            return false;
        }
        _cachedOrigin = norm;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            if (norm.Equals(DefaultOrigin, StringComparison.OrdinalIgnoreCase))
            {
                if (File.Exists(path)) File.Delete(path);
            }
            else
            {
                var json = JsonSerializer.Serialize(new StoredConfig { ServerUrl = norm });
                File.WriteAllText(path, json);
            }
        }
        catch (Exception ex)
        {
            ShellLog.Error($"ServerConfig.SaveOrigin failed: {ex.Message}");
        }
        return true;
    }
}

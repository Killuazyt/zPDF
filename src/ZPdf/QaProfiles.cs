using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ZPdf;

internal sealed class QaProfiles(string path, ICredentialStore credentials)
{
    internal sealed record Profile(string Id, string Name, string BaseUrl, string Model, string? CredentialId);
    internal sealed record PublicProfile(string Id, string Name, string BaseUrl, string Model, bool HasSecret);
    internal sealed record View(List<PublicProfile> Profiles, string ActiveId);
    private sealed record Settings(List<Profile> Profiles, string ActiveId);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly string file = Path.GetFullPath(path);
    private readonly string mutexName = "zPDF-qa-" + Convert.ToHexString(SHA256.HashData(
        Encoding.UTF8.GetBytes(Path.GetFullPath(path).ToUpperInvariant())));

    private T Access<T>(Func<Settings, T> action)
    {
        using var mutex = new Mutex(false, mutexName);
        try { if (!mutex.WaitOne(TimeSpan.FromSeconds(3))) throw new IOException("问答配置正在保存，请重试。"); }
        catch (AbandonedMutexException) { /* The previous writer installed a complete file or none. */ }
        try
        {
            var settings = File.Exists(file)
                ? JsonSerializer.Deserialize<Settings>(File.ReadAllBytes(file), Json) : new Settings([], "");
            if (settings?.Profiles is null) throw new InvalidDataException("无法读取问答模型配置。");
            return action(settings);
        }
        finally { mutex.ReleaseMutex(); }
    }

    private void Write(Settings settings)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var temporary = file + ".tmp";
        try
        {
            File.WriteAllBytes(temporary, JsonSerializer.SerializeToUtf8Bytes(settings, Json));
            File.Move(temporary, file, true);
        }
        finally { File.Delete(temporary); }
    }

    private static Profile Find(Settings state, string id) =>
        state.Profiles.Find(p => p.Id == id) ?? throw new InvalidOperationException("问答模型已移除，请重新选择。");

    // Credential IDs are opaque revisions. Install a new secret before publishing
    // its metadata, then retire the old one. A failed metadata write preserves the old pair.
    private static string Key(string id) => "zPDF/qa/" + Guid.Parse(id).ToString("D");
    private View Snapshot(Settings state) => new(state.Profiles.Select(p => new PublicProfile(
        p.Id, p.Name, p.BaseUrl, p.Model, p.CredentialId != null && !string.IsNullOrEmpty(credentials.Read(Key(p.CredentialId))))).ToList(), state.ActiveId);
    public View List() => Access(Snapshot);

    public View Save(string? id, string name, string baseUrl, string model, string? secret)
    {
        name = name.Trim();
        model = model.Trim();
        baseUrl = TranslationService.NormalizeBase(baseUrl.Trim());
        if (name.Length is 0 or > 100 || name.Any(char.IsControl)) throw new ArgumentException("请填写有效的服务显示名称。");
        if (model.Length is 0 or > 256 || model.Any(char.IsControl)) throw new ArgumentException("请填写服务提供的模型 ID。");
        secret = secret?.Trim();
        if (secret is { Length: > 0 } && (secret.Length > 2560 || secret.Any(c => !char.IsAscii(c) || char.IsControl(c) || c == ' ')))
            throw new ArgumentException("API Key 格式不正确。");
        return Access(state =>
        {
            var previous = string.IsNullOrEmpty(id) ? null : Find(state, id);
            var newCredential = string.IsNullOrEmpty(secret) ? null : Guid.NewGuid().ToString("D");
            string? carryCredential = previous?.BaseUrl == baseUrl ? previous.CredentialId : null;
            var profile = new Profile(previous?.Id ?? Guid.NewGuid().ToString("D"), name, baseUrl, model, newCredential ?? carryCredential);
            if (previous == null) state.Profiles.Add(profile);
            else state.Profiles[state.Profiles.IndexOf(previous)] = profile;
            state = state with { ActiveId = profile.Id };
            if (newCredential != null) credentials.Write(Key(newCredential), secret!);
            try { Write(state); }
            catch
            {
                if (newCredential != null) credentials.Delete(Key(newCredential));
                throw;
            }
            if (previous?.CredentialId is {} old && old != profile.CredentialId) credentials.Delete(Key(old));
            return Snapshot(state);
        });
    }

    public View Select(string id) => Access(state =>
    {
        Find(state,id);
        state = state with { ActiveId = id };
        Write(state);
        return Snapshot(state);
    });

    public View Delete(string id) => Access(state =>
    {
        var profile = Find(state, id);
        state.Profiles.Remove(profile);
        if (state.ActiveId == id) state = state with { ActiveId = state.Profiles.FirstOrDefault()?.Id ?? "" };
        Write(state);
        if (profile.CredentialId is {} credential) credentials.Delete(Key(credential));
        return Snapshot(state);
    });

    public (Profile Profile, string? Secret) Resolve(string id, string? expectedBase, string? expectedModel) => Access(state =>
    {
        var profile = Find(state, id);
        if ((expectedBase != null && expectedBase != profile.BaseUrl) || (expectedModel != null && expectedModel != profile.Model))
            throw new InvalidOperationException("模型配置已经更改，请重新核对接收方后发送。");
        var secret = profile.CredentialId is {} credential ? credentials.Read(Key(credential)) : null;
        if (string.IsNullOrEmpty(secret) && !new Uri(profile.BaseUrl).IsLoopback)
            throw new InvalidOperationException("请在问答模型设置里填写此服务的 API Key。");
        return (profile, secret);
    });
}

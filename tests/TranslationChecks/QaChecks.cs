using System.Net;
using System.Text;
using System.Text.Json;
using ZPdf;

static class QaChecks
{
    internal static async Task Run(string directory)
    {
        static void Check(bool value, string label)
        {
            if (!value) throw new Exception("QA check failed: " + label);
        }
        static async Task Fails<T>(Func<Task> action) where T : Exception
        {
            try { await action(); } catch (T) { return; }
            throw new Exception("Expected QA error " + typeof(T).Name);
        }
        static HttpResponseMessage Reply(string type, string body) =>
            new(HttpStatusCode.OK) {Content = new StringContent(body, Encoding.UTF8, type)};

        var file = Path.Combine(directory, "qa-test.json");
        var handler = new MockHandler();
        using var http = new HttpClient(handler);
        var vault = new TestCredentials();
        var qa = new QaService(file, http, vault);
        var other = new QaService(file, http, vault);
        var created = qa.Profiles.Save(null, "Cloud", "https://model.example/custom/v1/", "sample", "test-cloud-key");
        var local = other.Profiles.Save(null, "Ollama", "http://localhost:11434/v1", "local", null);
        Check(local.Profiles.Count == 2 && qa.Profiles.List().ActiveId == local.ActiveId, "cross-window profiles");
        var cloud = qa.Profiles.Select(created.ActiveId).Profiles.Single(x=>x.Id == created.ActiveId);
        Check(cloud.HasSecret && !File.ReadAllText(file).Contains("test-cloud-key"), "secret isolation");
        var emitted = new StringBuilder();
        Task Delta(string s) { emitted.Append(s); return Task.CompletedTask; }
        const string original = "first line\n第二行";
        const string question = "这个词指什么？";
        JsonElement Ask(string? expectedBase = null, string? historyRole = null) => JsonSerializer.SerializeToElement(new
        {
            profileId=cloud.Id, baseUrl=expectedBase ?? cloud.BaseUrl, model=cloud.Model,
            selection=original, before="前一段", after="后一段", question,
            history=new[] { new { role=historyRole ?? "user", content="上一个问题" }, new { role="assistant",content="上一个回答" } }
        });
        int count = 0;
        handler.Reply = async (request, ct) =>
        {
            count++;
            Check(request.RequestUri?.AbsoluteUri == "https://model.example/custom/v1/chat/completions", "custom endpoint path");
            Check(request.Headers.Authorization?.Parameter == "test-cloud-key", "profile credential");
            using var doc = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            var messages = doc.RootElement.GetProperty("messages");
            Check(messages.GetArrayLength()==4 && messages[2].GetProperty("content").GetString()=="上一个回答", "selected conversation history");
            var last = messages[3].GetProperty("content").GetString()!;
            Check(last.Contains(original) && last.Contains("前一段") && last.Contains("后一段") && last.Contains(question), "previewed material preserves paragraphs");
            Check(doc.RootElement.GetProperty("stream").GetBoolean(), "request streams");
            return Reply("text/event-stream", ": keepalive\r\n\r\ndata: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\r\n\r\n" +
                "data: {\"choices\":[{\"delta\":{\"content\":\"甲\"}}]}\n\n" +
                "data: {\"choices\":[{\"delta\":{\"content\":\"乙\"},\"finish_reason\":\"stop\"}]}\n\n" +
                "data: {\"choices\":[],\"usage\":{}}\n\ndata: [DONE]\n\n");
        };
        Check(await qa.AskAsync(Ask(),Delta,default)=="甲乙" && emitted.ToString()=="甲乙" && count==1, "SSE incremental response");
        await Fails<ArgumentException>(()=>qa.AskAsync(Ask(historyRole:"system"),Delta,default));
        await Fails<InvalidOperationException>(()=>qa.AskAsync(Ask("https://other.example/v1"),Delta,default));
        Check(count == 1, "no calls for invalid history or changed destination");
        const string json = "{\"choices\":[{\"message\":{\"content\":\"完整回答\"},\"finish_reason\":\"stop\"}]}";
        handler.Reply = (_,_) => { count++; return Task.FromResult(Reply("application/json",json)); };
        Check(await qa.AskAsync(Ask(),Delta,default)=="完整回答" && count==2, "one call for complete JSON");
        handler.Reply = async (r,ct) =>
        {
            Check(r.Headers.Authorization == null && r.RequestUri!.IsLoopback, "keyless loopback test");
            using var doc = JsonDocument.Parse(await r.Content!.ReadAsStringAsync(ct));
            var m = doc.RootElement.GetProperty("messages");
            Check(m.GetArrayLength()==1 && m[0].GetProperty("content").GetString()=="Reply with OK.", "probe contains only fixed text");
            return Reply("application/json",json);
        };
        await qa.TestAsync(local.ActiveId, default);
        emitted.Clear();
        handler.Reply = (_,_) => Task.FromResult(Reply("text/event-stream","data: {\"choices\":[{\"delta\":{\"content\":\"部分\"}}]}\n\n"));
        await Fails<EndOfStreamException>(()=>qa.AskAsync(Ask(),Delta,default));
        Check(emitted.ToString()=="部分", "interrupted responses expose received text");
        handler.Reply = (_,_) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.TooManyRequests));
        await Fails<InvalidOperationException>(()=>qa.AskAsync(Ask(),Delta,default));
        using var stopped = new CancellationTokenSource();
        handler.Reply = async (_,ct) => { await Task.Delay(Timeout.Infinite,ct); throw new InvalidOperationException(); };
        var pending = qa.AskAsync(Ask(),Delta,stopped.Token);
        stopped.Cancel();
        await Fails<OperationCanceledException>(()=>pending);

        var oldFile = File.ReadAllText(file);
        await Fails<ArgumentException>(()=>Task.Run(()=>qa.Profiles.Save(cloud.Id,"bad","http://cloud.example/v1","model","")));
        Check(File.ReadAllText(file)==oldFile, "invalid remote http preserves config");
        var moved=qa.Profiles.Save(cloud.Id,"New recipient","https://new.example/chat/completions","sample",null);
        Check(!moved.Profiles.Single(p=>p.Id==cloud.Id).HasSecret, "destination changes discard previous key");
        await Fails<InvalidOperationException>(()=>qa.TestAsync(cloud.Id,default));
        Check(other.Profiles.Delete(cloud.Id).ActiveId==local.ActiveId, "delete selects remaining profile");
        Check(qa.Profiles.Delete(local.ActiveId).ActiveId=="", "deleting final profile");
        Console.WriteLine("QA checks passed: profile/credential isolation, source preview, history, SSE, JSON, failure, cancellation and live fixed probe.");
    }
}

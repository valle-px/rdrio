export async function onRequest(context) {
  try {
    const { request } = context;
    const { searchParams } = new URL(request.url);
    const scUrl = searchParams.get('url');
    if (!scUrl) {
      return new Response(JSON.stringify({ error: 'Missing url param' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Resolve SoundCloud track info via oEmbed (public endpoint)
    const oEmbedUrl = `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(scUrl)}`;
    const oEmbedRes = await fetch(oEmbedUrl);
    if (!oEmbedRes.ok) {
      return new Response(JSON.stringify({ error: 'oEmbed fetch failed', status: oEmbedRes.status }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    const oEmbed = await oEmbedRes.json();

    // Extract track ID from oEmbed HTML
    const match = oEmbed.html.match(/tracks%2F(\\d+)/);
    if (!match) {
      return new Response(JSON.stringify({ error: 'Track ID not found in oEmbed' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    const trackId = match[1];

    // Fetch stream info from SoundCloud API v1 (public endpoint)
    const apiUrl = `https://api-v2.soundcloud.com/tracks/${trackId}?client_id=u2ydppvwXCUxV6VITwH4OXk8JBySpoNr`;
    const apiRes = await fetch(apiUrl);
    if (!apiRes.ok) {
      return new Response(JSON.stringify({ error: 'Track API fetch failed', status: apiRes.status }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    const trackData = await apiRes.json();

    // Find progressive MP3 stream
    const stream = (trackData.media && trackData.media.transcodings)
      ? trackData.media.transcodings.find(t => t.format.protocol === 'progressive')
      : null;
    if (!stream) {
      return new Response(JSON.stringify({ error: 'No progressive stream found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Get direct MP3 URL
    const streamRes = await fetch(`${stream.url}?client_id=u2ydppvwXCUxV6VITwH4OXk8JBySpoNr`);
    if (!streamRes.ok) {
      return new Response(JSON.stringify({ error: 'Stream URL fetch failed', status: streamRes.status }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    const streamData = await streamRes.json();

    return new Response(JSON.stringify({ stream_url: streamData.url }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}
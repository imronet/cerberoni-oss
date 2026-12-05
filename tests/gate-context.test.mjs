import assert from "node:assert/strict";
import test from "node:test";
import { bogotaDateInfo, buildThreadWorkingMemory } from "../lib/gate/context.ts";

test("bogotaDateInfo computes America/Bogota calendar date accurately", () => {
  // 2026-11-28T03:00:00Z is still 2026-11-27 22:00 in America/Bogota (UTC-5).
  const info = bogotaDateInfo(new Date("2026-11-28T03:00:00Z"));
  assert.equal(info.isoDate, "2026-11-27");
  assert.equal(info.year, 2026);
  assert.equal(info.month, 11);
  assert.equal(info.day, 27);
});

test("buildThreadWorkingMemory extracts latest lists and collects shownCinemaKeys across turns", () => {
  const jobMap = new Map([
    ["job-1", { results: [{ media_type: "tv", tmdb_id: 95396, title: "Severance", year: "2022", availability: "available" }] }],
  ]);
  const { memory, shownCinemaKeys } = buildThreadWorkingMemory([
    {
      prompt: "dame otra lista",
      reply: "Aquí tienes otras opciones.",
      cinema_recommendations: {
        items: [
          { media_type: "movie", tmdb_id: 101, title: "New Comedy", year: "2026", rating: 7.4, genres: ["Comedia"], overview: "Una comedia fresca." },
        ],
      },
    },
    {
      prompt: "busca severance",
      reply: "Encontré resultados.",
      job_id: "job-1",
      cinema_recommendations: {
        items: [
          { media_type: "movie", tmdb_id: 202, title: "Older Pick", year: "2025", rating: 7.8, genres: ["Drama"] },
        ],
      },
      music_recommendations: {
        items: [
          { title: "Rumble", artist: "Skrillex", album: "Quest for Fire" },
        ],
      },
    },
  ], jobMap);

  assert.equal(memory.ultima_lista_cine?.length, 1);
  assert.equal(memory.ultima_lista_cine?.[0].titulo, "New Comedy");
  assert.equal(memory.ultima_lista_musica?.[0].artista, "Skrillex");
  assert.equal(memory.ultima_busqueda_homelab?.[0].titulo, "Severance");
  assert.deepEqual(shownCinemaKeys.sort(), ["movie:101", "movie:202"]);
});

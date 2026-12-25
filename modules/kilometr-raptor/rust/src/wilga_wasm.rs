use std::sync::{Mutex, OnceLock};

use wasmi::{Config, Engine, Linker, Memory, Module, Store, TypedFunc};

struct WilgaFrontend {
    store: Store<()>,
    memory: Memory,
    alloc: TypedFunc<i32, i32>,
    dealloc: TypedFunc<(i32, i32), ()>,
    free_string: TypedFunc<i32, ()>,
    normalize: TypedFunc<(i32, i32), i32>,
    phonemize: TypedFunc<(i32, i32), i32>,
}

static FRONTEND: OnceLock<Mutex<Option<WilgaFrontend>>> = OnceLock::new();

fn frontend_slot() -> &'static Mutex<Option<WilgaFrontend>> {
    FRONTEND.get_or_init(|| Mutex::new(None))
}

pub fn load_frontend(wasm_bytes: &[u8]) -> Result<(), String> {
    let mut config = Config::default();
    config.wasm_simd(true);
    config.wasm_relaxed_simd(true);
    config.wasm_bulk_memory(true);
    config.wasm_multi_value(true);
    config.wasm_mutable_global(true);
    config.wasm_sign_extension(true);
    config.wasm_reference_types(true);
    config.wasm_saturating_float_to_int(true);

    let engine = Engine::new(&config);
    let module = Module::new(&engine, wasm_bytes)
        .map_err(|err| format!("Nie udało się sparsować modułu WASM Wilga: {err}"))?;
    let mut store = Store::new(&engine, ());
    let linker = <Linker<()>>::new(&engine);
    let instance = linker
        .instantiate(&mut store, &module)
        .map_err(|err| format!("Nie udało się utworzyć instancji WASM Wilga: {err}"))?
        .start(&mut store)
        .map_err(|err| format!("Nie udało się uruchomić instancji WASM Wilga: {err}"))?;

    let memory = instance
        .get_memory(&store, "memory")
        .ok_or_else(|| "Brak eksportu memory w fonemizerze Wilga".to_string())?;
    let alloc = instance
        .get_typed_func::<i32, i32>(&store, "alloc")
        .map_err(|err| format!("Brak eksportu alloc: {err}"))?;
    let dealloc = instance
        .get_typed_func::<(i32, i32), ()>(&store, "dealloc")
        .map_err(|err| format!("Brak eksportu dealloc: {err}"))?;
    let free_string = instance
        .get_typed_func::<i32, ()>(&store, "free_string")
        .map_err(|err| format!("Brak eksportu free_string: {err}"))?;
    let normalize = instance
        .get_typed_func::<(i32, i32), i32>(&store, "normalize")
        .map_err(|err| format!("Brak eksportu normalize: {err}"))?;
    let phonemize = instance
        .get_typed_func::<(i32, i32), i32>(&store, "phonemize")
        .map_err(|err| format!("Brak eksportu phonemize: {err}"))?;

    let mut guard = frontend_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = Some(WilgaFrontend {
        store,
        memory,
        alloc,
        dealloc,
        free_string,
        normalize,
        phonemize,
    });
    Ok(())
}

pub fn call_frontend(fn_name: &str, input: &str) -> Result<String, String> {
    let mut guard = frontend_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let frontend = guard
        .as_mut()
        .ok_or_else(|| "Fonemizer Wilga nie został załadowany".to_string())?;

    let target = match fn_name {
        "normalize" => frontend.normalize,
        "phonemize" => frontend.phonemize,
        other => return Err(format!("Nieznana funkcja fonemizera Wilga: {other}")),
    };

    let bytes = input.as_bytes();
    let len = i32::try_from(bytes.len()).map_err(|_| "Tekst wejściowy jest zbyt długi".to_string())?;
    let in_ptr = frontend
        .alloc
        .call(&mut frontend.store, len)
        .map_err(|err| format!("Błąd alloc w fonemizerze Wilga: {err}"))?;
    if in_ptr < 0 {
        return Err("Nieprawidłowy wskaźnik pamięci alloc".to_string());
    }

    let write_res = frontend
        .memory
        .write(&mut frontend.store, in_ptr as usize, bytes)
        .map_err(|err| format!("Błąd zapisu pamięci WASM: {err}"));
    if let Err(err) = write_res {
        let _ = frontend.dealloc.call(&mut frontend.store, (in_ptr, len));
        return Err(err);
    }

    let call_res = target
        .call(&mut frontend.store, (in_ptr, len))
        .map_err(|err| format!("Błąd wywołania {fn_name}: {err}"));
    let _ = frontend.dealloc.call(&mut frontend.store, (in_ptr, len));
    let out_ptr = call_res?;
    if out_ptr <= 0 {
        return Err(format!("Funkcja {fn_name} zwróciła pusty wskaźnik"));
    }

    let raw_bytes = {
        let mem = frontend.memory.data(&frontend.store);
        let start = out_ptr as usize;
        if start >= mem.len() {
            let _ = frontend.free_string.call(&mut frontend.store, out_ptr);
            return Err("Wskaźnik wyjściowy poza pamięcią WASM".to_string());
        }
        let tail = &mem[start..];
        let nul = tail
            .iter()
            .position(|&b| b == 0)
            .ok_or_else(|| "Brak znaku końca napisu w pamięci WASM".to_string());
        match nul {
            Ok(end) => tail[..end].to_vec(),
            Err(err) => {
                let _ = frontend.free_string.call(&mut frontend.store, out_ptr);
                return Err(err);
            }
        }
    };

    let _ = frontend.free_string.call(&mut frontend.store, out_ptr);
    String::from_utf8(raw_bytes)
        .map_err(|err| format!("Nieprawidłowy UTF-8 z fonemizera Wilga: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_wasm_payload() {
        assert!(load_frontend(b"not-wasm").is_err());
    }

    #[test]
    fn runs_real_wilga_wasm_when_present_in_tmp() {
        let path = std::path::Path::new("/tmp/kilometr-wilga-r2-030/wilga_pl.wasm");
        if !path.exists() {
            return;
        }
        let bytes = std::fs::read(path).expect("odczyt wilga_pl.wasm");
        load_frontend(&bytes).expect("ładowanie wilga_pl.wasm z SIMD128");
        let norm = call_frontend("normalize", "Za 200 m skręć w prawo za Orlenem.")
            .expect("normalize");
        assert!(norm.contains("dwieście"), "normalize={norm}");
        let ph = call_frontend("phonemize", "Za dwieście metrów skręć w prawo.")
            .expect("phonemize");
        assert!(ph.contains("\"ids\":["), "phonemize={ph}");
        assert!(ph.contains("\"stress\":["), "phonemize={ph}");
    }
}

use kilometr_raptor::bike_nav::{handle_bike_route_detailed_cmd, BIKE_DETAILED_MAGIC};
use kilometr_raptor::foot_router::load_foot_tile;
use std::io::{self, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut payload = Vec::with_capacity(40);
    payload.extend_from_slice(&BIKE_DETAILED_MAGIC.to_le_bytes());
    payload.extend_from_slice(&2_u32.to_le_bytes());
    for _ in 0..4 {
        let coordinate: f64 = args.next().ok_or("Brak współrzędnej")?.parse()?;
        payload.extend_from_slice(&coordinate.to_le_bytes());
    }

    while let Some(x) = args.next() {
        let y = args.next().ok_or("Brak współrzędnej kafelka")?;
        let file = args.next().ok_or("Brak pliku kafelka")?;
        let bytes = std::fs::read(file)?;
        if !load_foot_tile(x.parse()?, y.parse()?, &bytes) {
            return Err("Nie można wczytać kafelka".into());
        }
    }

    let route = handle_bike_route_detailed_cmd(&payload);
    if route.is_empty() {
        return Err("Brak trasy rowerowej".into());
    }
    io::stdout().write_all(&route)?;
    Ok(())
}

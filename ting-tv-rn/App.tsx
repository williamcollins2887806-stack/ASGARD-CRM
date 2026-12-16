/**
 * Ting TV — нативный клиент зала (React Native / Android TV).
 *
 * Экраны без библиотеки роутера: заставка, вход, замер скорости, зал. Так
 * меньше зависимостей и предсказуемее поведение фокуса по D-pad на телевизоре.
 *
 * D-422: заставка при запуске — пока грузятся разрешения и SDK, вместо пустого
 * экрана показываем фирменный знак Asgard Service.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { BackHandler, StatusBar, StyleSheet, View } from 'react-native';
import JoinScreen from './src/JoinScreen';
import MeetingScreen from './src/MeetingScreen';
import SpeedScreen from './src/SpeedScreen';
import AudioDiagScreen from './src/AudioDiagScreen';
import Backdrop from './src/Backdrop';
import SplashScreen from './src/SplashScreen';
import { ensureMediaPermissions } from './src/permissions';
import { COLORS } from './src/theme';

type Screen =
  | { name: 'join' }
  | { name: 'speed'; code: string }
  | { name: 'audio-diag' }
  | { name: 'room'; code: string; pin: string };

/** Минимальная длительность заставки: чтобы не мигала на быстром старте. */
const SPLASH_MIN_MS = 1800;

function App(): React.JSX.Element {
  const [screen, setScreen] = useState<Screen>({ name: 'join' });
  /* Код нужен экрану замера, чтобы измерить отдачу на реальный эндпоинт
     комнаты, а не в пустоту. */
  const [lastCode, setLastCode] = useState('');
  const [splash, setSplash] = useState(true);

  /* D-405: спрашиваем камеру и микрофон сразу при запуске, а не в момент
     подключения. На телеке человек видит системный диалог и пультом даёт
     «Разрешить». Повторно диалог не покажется, если уже выдано. */
  useEffect(() => {
    let alive = true;
    const startedAt = Date.now();

    (async () => {
      await ensureMediaPermissions().catch(() => {});
      /* Держим заставку минимум SPLASH_MIN_MS, даже если разрешения уже есть. */
      const left = SPLASH_MIN_MS - (Date.now() - startedAt);
      if (left > 0) await new Promise((r) => setTimeout(r, left));
      if (alive) setSplash(false);
    })();

    return () => { alive = false; };
  }, []);

  /* D-423: «Назад» на пульте не должен закрывать приложение из зала.
     Костя: «кнопка назад сразу закрывает приложение». Правильное поведение —
     спросить подтверждение и вернуться на ввод кода. Сама модалка живёт
     внутри MeetingScreen (там есть доступ к состоянию комнаты), поэтому здесь
     перехватываем только корневые экраны. */
  const inRoom = screen.name === 'room';
  useEffect(() => {
    if (inRoom) return undefined; // зал обрабатывает сам
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (screen.name === 'speed' || screen.name === 'audio-diag') {
        setScreen({ name: 'join' });
        return true;
      }
      /* На вводе кода — отдаём системе: пусть закроет приложение. */
      return false;
    });
    return () => sub.remove();
  }, [inRoom, screen.name]);

  const handleJoin = useCallback((code: string, pin: string) => {
    setLastCode(code);
    setScreen({ name: 'room', code, pin });
  }, []);

  const handleLeave = useCallback(() => setScreen({ name: 'join' }), []);

  if (splash) {
    return (
      <View style={styles.root}>
        <StatusBar hidden />
        <SplashScreen subtitle="Тинг · переговорная" />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <StatusBar hidden />
      <Backdrop>
        {screen.name === 'join' ? (
          <JoinScreen
            onJoin={handleJoin}
            busy={false}
            error=""
            onSpeed={() => setScreen({ name: 'speed', code: lastCode })}
            onAudioDiag={() => setScreen({ name: 'audio-diag' })}
          />
        ) : null}
        {screen.name === 'speed' ? (
          <SpeedScreen code={screen.code} onBack={handleLeave} />
        ) : null}
        {screen.name === 'audio-diag' ? (
          <AudioDiagScreen onBack={handleLeave} />
        ) : null}
        {screen.name === 'room' ? (
          <MeetingScreen code={screen.code} pin={screen.pin} onLeave={handleLeave} />
        ) : null}
      </Backdrop>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.bg0 },
});

export default App;

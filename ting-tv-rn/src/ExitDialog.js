import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, BackHandler, Easing, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { COLORS, FONT, WEIGHT, MOTION, RADIUS, SHADOW } from './theme';

/**
 * Диалог подтверждения выхода из конференции.
 *
 * Требование Кости: «Назад» на пульте сейчас сразу закрывает приложение.
 * Нужно: диалог «Покинуть конференцию?», кнопки «Выйти» (в стиле кнопки
 * выхода из дока) и «Остаться». При подтверждении — на экран ввода кода,
 * а не на главный экран телевизора.
 *
 * Фокус по умолчанию — на «Остаться»: случайное нажатие пульта не должно
 * выбрасывать из зала.
 */
function DialogButton({ label, primary, focused, onPress, onFocus, accessibilityLabel }) {
  return (
    <Pressable
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel || label}
      focusable
      onPress={onPress}
      onFocus={onFocus}
      style={[
        styles.btn,
        primary && styles.btnPrimary,
        focused && (primary ? styles.btnPrimaryFocused : styles.btnFocused),
      ]}
    >
      <Text style={[styles.btnText, primary && styles.btnPrimaryText, focused && styles.btnTextFocused]}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * @param {object} props
 * @param {boolean} props.visible
 * @param {() => void} props.onConfirm — подтверждённый выход
 * @param {() => void} props.onCancel — остаться в зале
 * @param {'leave'|'home'} [props.mode] — «Выйти» (в CRM) или «Домой» (закрыть)
 */
export default function ExitDialog({ visible, onConfirm, onCancel, mode = 'leave' }) {
  const [focus, setFocus] = useState('cancel');
  const fade = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) setFocus('cancel');
    Animated.timing(fade, {
      toValue: visible ? 1 : 0,
      duration: MOTION.chip,
      easing: Easing.bezier(0.2, 0, 0.2, 1),
      useNativeDriver: true,
    }).start();
  }, [visible, fade]);

  /* «Назад» при открытом диалоге — закрыть диалог, а не выйти из зала. */
  useEffect(() => {
    if (!visible) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onCancel && onCancel();
      return true;
    });
    return () => sub.remove();
  }, [visible, onCancel]);

  const confirm = useCallback(() => {
    onConfirm && onConfirm();
  }, [onConfirm]);

  const cancel = useCallback(() => {
    onCancel && onCancel();
  }, [onCancel]);

  if (!visible) return null;

  return (
    <Modal transparent animationType="none" visible statusBarTranslucent onRequestClose={cancel}>
      <Animated.View style={[styles.backdrop, { opacity: fade }]}>
        <View style={styles.card}>
          <Text style={styles.title}>
            {mode === 'home' ? 'Закрыть приложение?' : 'Покинуть конференцию?'}
          </Text>
          <Text style={styles.body}>
            {mode === 'home'
              ? 'Конференция будет завершена, приложение закроется.'
              : 'Вы вернётесь на экран ввода кода. Конференция останется для других участников.'}
          </Text>

          <View style={styles.row}>
            <DialogButton
              label="Остаться"
              focused={focus === 'cancel'}
              onFocus={() => setFocus('cancel')}
              onPress={cancel}
              accessibilityLabel="Остаться в конференции"
            />
            <DialogButton
              label="Выйти"
              primary
              focused={focus === 'confirm'}
              onFocus={() => setFocus('confirm')}
              onPress={confirm}
              accessibilityLabel="Покинуть конференцию"
            />
          </View>
        </View>
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(8,9,12,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 48,
  },
  card: {
    width: 640,
    maxWidth: '92%',
    backgroundColor: COLORS.bg2,
    borderRadius: RADIUS.xl,
    borderWidth: 1,
    borderColor: COLORS.line,
    paddingHorizontal: 36,
    paddingVertical: 30,
    ...SHADOW.level3,
  },
  title: {
    color: COLORS.t1,
    fontSize: FONT.h2,
    fontWeight: WEIGHT.medium,
    letterSpacing: 0.2,
  },
  body: {
    color: COLORS.t2,
    fontSize: FONT.body,
    lineHeight: 24,
    marginTop: 12,
  },
  row: { flexDirection: 'row', gap: 14, marginTop: 28, justifyContent: 'flex-end' },
  btn: {
    minWidth: 176,
    height: 58,
    borderRadius: RADIUS.md,
    borderWidth: 2,
    borderColor: COLORS.lineStrong,
    backgroundColor: COLORS.panelHi,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 22,
  },
  btnPrimary: { backgroundColor: COLORS.danger, borderColor: COLORS.danger },
  btnFocused: { borderColor: COLORS.gold, backgroundColor: COLORS.goldGlow },
  btnPrimaryFocused: { borderColor: COLORS.goldLite, backgroundColor: '#f2596b' },
  btnText: { color: COLORS.t1, fontSize: FONT.small, fontWeight: WEIGHT.semibold },
  btnPrimaryText: { color: '#fff' },
  btnTextFocused: { color: COLORS.goldLite },
});
